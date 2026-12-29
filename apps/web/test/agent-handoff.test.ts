// @vitest-environment happy-dom
// 交给 Agent: who is offered it and what it takes along, then the whole way in the real shell with only the network stood in for.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskDetail, TaskSummary } from '@latch-code/protocol'
import { conversationToken } from '../src/conversation/conversationDraft.ts'
import { writeReplyQuote } from '../src/conversation/replyQuote.ts'
import { pageApi } from '../src/core/api.ts'
import { bindAllAuthorities } from '../src/core/authorityRegistry.ts'
import type { EventStreamHandlers } from '../src/core/eventStream.ts'
import { setLocale } from '../src/core/i18n.ts'
import { useHarness } from '../src/core/useHarness.ts'
import { agentHandoffBrief, agentHandoffProject, agentTakers, handedOverNow } from '../src/handoffs/agentHandoff.ts'
import { setPreference } from '../src/preferences.ts'
import { AuthenticatedShell } from '../src/shell/AuthenticatedShell.tsx'

/** The page's change stream, answered once the page is drawn. */
const stream = vi.hoisted(() => ({ open: () => {}, event: (_message: { event: string; data: string }) => {} }))
vi.mock('../src/core/eventStream.ts', async original => ({
  ...(await original<typeof import('../src/core/eventStream.ts')>()),
  connectEventStream: (_url: string, handlers: EventStreamHandlers) => {
    stream.open = handlers.onOpen
    stream.event = handlers.onEvent as typeof stream.event
    return { open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }
  },
}))

const at = '2026-12-28T00:00:00.000Z'
const id = (n: number) => `agt_00000000-0000-4000-8000-00000000000${n}`
const [LEAD, BUSY, PEER, AWAY, QUIET] = [1, 2, 3, 4, 5].map(id) as [string, string, string, string, string]
const agent = (owner: string, name: string, extra: object = {}) => ({
  id: owner,
  name,
  description: name + '的职责',
  avatar: { kind: 'face', bracket: 'square', hue: 'slate', eyes: 'dots' },
  harnessId: 'standard',
  mode: 'agent',
  revision: 1,
  skillCount: 0,
  memoryCount: 0,
  sessionCount: 0,
  available: true,
  canAutomate: false,
  canDispatchCode: true,
  ...extra,
})
const chat = (session: string, owner: string): TaskSummary =>
  ({ id: session, title: session, status: 'idle', harnessId: 'standard', updatedAt: at, agent: { customAgentId: owner } }) as TaskSummary
const code = (extra: Partial<TaskSummary> = {}): TaskSummary =>
  ({
    id: 'code-1',
    title: '修复重连',
    status: 'idle',
    harnessId: 'standard',
    updatedAt: at,
    workspaceId: 'work',
    branch: 'fix/reconnect',
    ...extra,
  }) as TaskSummary

const snapshotOf = (extra: object = {}, { scopes = ['view', 'run'], dataScope = 'all', features = {} } = {}) =>
  ({
    instanceId: 'host',
    host: { hostId: 'a'.repeat(52), devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: true,
    hostName: 'mac',
    revision: 1,
    tasksComplete: true,
    approvals: [],
    customAgents: [agent(QUIET, '资料'), agent(PEER, '评审', { defaultProjectId: 'work' }), agent(LEAD, '研发统筹')],
    tasks: [chat('lead-chat', LEAD), chat('peer-chat', PEER), code()],
    handoffs: [],
    agentChats: {
      [LEAD]: { state: 'ready', sessionId: 'lead-chat' },
      [PEER]: { state: 'ready', sessionId: 'peer-chat' },
      [QUIET]: { state: 'empty' },
    },
    projectCoordinators: [
      {
        projectId: 'work',
        revision: 1,
        milestone: 1,
        memoryCount: 0,
        coordinator: { agentId: LEAD, name: '研发统筹', sharePersonalMemory: false, dispatchMode: 'always', canDispatch: true },
      },
    ],
    catalog: {
      features: {
        messageIdentity: true,
        customAgents: true,
        singleAgentChat: true,
        agentDirectDispatch: true,
        handoffs: true,
        projectCoordinators: true,
        workItems: true,
        ...features,
      },
      defaults: { harnessId: 'standard', workspaceId: 'work', providerId: 'svc', model: 'm1' },
      harnesses: [
        {
          id: 'standard',
          name: 'Standard',
          kind: 'builtin',
          level: 'L1',
          status: 'ready',
          skills: 'server',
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
        { id: 'docs', name: '文档', path: '/srv/docs' },
        { id: 'gone', name: '旧项目', path: '/srv/gone', unavailable: '文件夹不在了' },
        { id: 'work', name: '重连', path: '/srv/work' },
      ],
      providers: [{ id: 'svc', name: 'Svc', kind: 'openai-compatible', models: ['m1'], defaultModel: 'm1' }],
    },
    device: {
      id: 'dev_' + 'a'.repeat(22),
      name: 'Device',
      current: true,
      listener: 'unix',
      scopes,
      status: 'active',
      dataScope,
      renewAfter: '',
      createdAt: '',
      lastSeenAt: '',
      credentialExpiresAt: '',
      fingerprint: '',
      pairedBy: { method: 'invitation' },
    },
    ...extra,
  }) as unknown as AppSnapshot
type Shell = Parameters<typeof agentHandoffProject>[0]
const shellOf = (snapshot = snapshotOf(), connection = 'connected') =>
  ({ snapshot, catalog: snapshot.catalog, access: { scopes: new Set(snapshot.device.scopes) }, connection }) as unknown as Shell

describe('where it is offered', () => {
  it('is for an ordinary code session of a saved project alone', () => {
    const project = (extra: Partial<TaskSummary>) => agentHandoffProject(shellOf(), code(extra))
    expect(project({})).toBe('work')
    // Handing over does not wait for the session: a run that is stuck is a reason to.
    expect(project({ status: 'running' })).toBe('work')
    expect(project({ worktree: { branch: 'fix/reconnect', removed: true } })).toBe('work')
    for (const never of [
      { workspaceId: undefined },
      { workspaceId: 'default' },
      { workspaceId: 'gone' },
      { workspaceId: 'elsewhere' },
      { archived: true },
      { agent: { customAgentId: PEER } },
      { agentPrivate: true },
      { generalChat: true },
      { personal: { assistantId: 'x' } },
      { roomOf: { roomId: 'room-1' } },
      { reviewOf: {} },
      { projectCoordinatorOf: { projectId: 'work', agentId: LEAD } },
      { automationId: 'aut' },
      { origin: { app: 'plugin/page' } },
      { pluginCreation: true },
      { imported: { from: 'codex' } },
    ] as unknown as Array<Partial<TaskSummary>>)
      expect(project(never), JSON.stringify(never)).toBeUndefined()
    expect(agentHandoffProject(shellOf(), undefined)).toBeUndefined()
  })

  it('needs a device that may read everything and run, and an Agent here that takes tasks', () => {
    const offered = (...options: Parameters<typeof snapshotOf>) => agentHandoffProject(shellOf(snapshotOf(...options)), code())
    expect(offered({}, { dataScope: 'files' })).toBeUndefined()
    expect(offered({}, { dataScope: 'work' })).toBeUndefined()
    expect(offered({}, { scopes: ['view'] })).toBeUndefined()
    expect(offered({}, { features: { agentDirectDispatch: false } })).toBeUndefined()
    expect(offered({ customAgents: undefined })).toBeUndefined()
    const away = { workComputer: { hostId: 'b'.repeat(52), agentId: AWAY } }
    expect(offered({ customAgents: [agent(AWAY, '远方', away), agent(PEER, '评审', { canDispatchCode: false })] })).toBeUndefined()
    // One that only has to wait is still somebody to choose, with its reason beside it.
    expect(offered({ customAgents: [agent(PEER, '评审', { available: false })] })).toBe('work')
    expect(agentHandoffProject(shellOf(snapshotOf(), 'reconnecting'), code())).toBeUndefined()
  })

  it('lists the Agents of the project first, as its overview does, then the others, and says who has to wait', () => {
    const snapshot = snapshotOf({
      customAgents: [
        agent(QUIET, '资料'),
        agent(AWAY, '远方', { workComputer: { hostId: 'b'.repeat(52), agentId: AWAY }, defaultProjectId: 'work' }),
        agent(PEER, '评审', { defaultProjectId: 'work', available: false, unavailableReason: 'Harness 未安装' }),
        agent(BUSY, '值班'),
        agent(LEAD, '研发统筹'),
      ],
      agentChats: {
        [LEAD]: { state: 'ready', sessionId: 'lead-chat' },
        [BUSY]: { state: 'ready', sessionId: 'busy-chat' },
        [QUIET]: { state: 'empty' },
      },
      tasks: [
        chat('lead-chat', LEAD),
        chat('busy-chat', BUSY),
        code({ id: 'code-2', status: 'running', board: { card: true, group: 'running' } } as Partial<TaskSummary>),
      ],
      handoffs: [
        {
          id: 'hf_0',
          sourceSessionId: 'busy-chat',
          targetSessionId: 'code-2',
          status: 'started',
          returnScope: 'summary',
          agentDispatched: true,
          updatedAt: at,
        },
      ],
    })
    const takers = agentTakers(shellOf(snapshot), 'work', Date.parse(at))
    expect(takers.map(({ agent, ties, reason }) => [agent.name, ties.map(tie => tie.kind), reason])).toEqual([
      ['研发统筹', ['lead'], undefined],
      ['值班', ['running'], undefined],
      ['评审', ['home'], 'Harness 未安装'],
      ['资料', [], undefined],
    ])
  })
})

describe('what it takes along', () => {
  beforeEach(() => setLocale('zh-CN'))
  const brief = (parts?: Parameters<typeof agentHandoffBrief>[1], task: Partial<TaskSummary> = {}) => agentHandoffBrief(code(task), parts)

  it('names the session and its branch, and nothing it cannot know', () => {
    expect(brief()).toEqual({ goal: '接着做代码会话「修复重连」里的工作（分支 fix/reconnect）。', left: false, secret: false })
    expect(brief({}, { branch: undefined }).goal).toBe('接着做代码会话「修复重连」里的工作。')
    expect(brief({}, { branch: undefined, worktree: { branch: 'latch/one' } }).goal).toContain('（分支 latch/one）')
    expect(brief({}, { title: ' ' }).goal).toContain('「未命名会话」')
    setLocale('en')
    expect(brief().goal).toBe('Continue the work in the Code session “修复重连” (branch fix/reconnect).')
  })

  it('starts from what was being written, and quotes what was selected once', () => {
    const selection = '重试没有上限\n每次都等 1 秒'
    expect(brief({ draft: ' 改成指数退避 ' }).goal).toBe('改成指数退避\n\n来自代码会话「修复重连」（分支 fix/reconnect）。')
    expect(brief({ selection }).goal).toBe(
      '接着做代码会话「修复重连」里的工作（分支 fix/reconnect）。\n\n对话里选中的内容：\n> 重试没有上限\n> 每次都等 1 秒',
    )
    expect(brief({ draft: '改成指数退避', selection }).goal).toMatch(
      /^改成指数退避\n\n来自代码会话.*\n\n对话里选中的内容：\n> 重试没有上限/u,
    )
    const quote = writeReplyQuote({ sessionId: 'code-1', messageId: 'a1', offset: 3, text: selection })
    const twice = brief({ draft: `${quote}\n\n改成指数退避`, selection })
    expect(twice.goal).toBe('> 重试没有上限\n> 每次都等 1 秒\n\n改成指数退避\n\n来自代码会话「修复重连」（分支 fix/reconnect）。')
    expect(twice.left).toBe(false)
    const long = brief({ selection: '长'.repeat(5000) }).goal
    expect(long.length).toBeLessThan(2100)
    expect(long.endsWith('…')).toBe(true)
  })

  it('leaves out markers that only that session can read, and anything that looks like a credential', () => {
    const reference = conversationToken('00000000-0000-4000-8000-000000000001', '另一个会话')
    expect(brief({ draft: `参考 ${reference} 改一下` })).toMatchObject({ goal: expect.stringMatching(/^参考\s+改一下\n/u), left: true })
    const key = 'sk-ant-' + 'a'.repeat(24)
    const hidden = brief({ draft: `用 ${key} 试试`, selection: key }, { title: key })
    expect(hidden.goal).toBe('接着做代码会话「未命名会话」里的工作（分支 fix/reconnect）。')
    expect(hidden.secret).toBe(true)
    // One of the two being a credential does not take the other away.
    expect(brief({ draft: '换个写法', selection: key })).toMatchObject({ goal: expect.stringMatching(/^换个写法\n\n来自/u), secret: true })
  })
})

it('follows the state the Host lists for a task handed over, and keeps the answer until it does', () => {
  const made = { id: 'hf_1', status: 'starting', returnScope: 'summary' } as Parameters<typeof handedOverNow>[0][0]['handoff']
  const items = [{ handoff: made, agentId: PEER, name: '评审' }]
  expect(handedOverNow(items, {})[0]!.handoff).toBe(made)
  const row = {
    id: 'hf_1',
    sourceSessionId: 'peer-chat',
    targetSessionId: 'code-9',
    status: 'returned',
    returnScope: 'summary',
    updatedAt: at,
  }
  expect(handedOverNow(items, { handoffs: [row] as AppSnapshot['handoffs'] })[0]!.handoff).toMatchObject({
    status: 'returned',
    targetSessionId: 'code-9',
  })
})

let snapshot: AppSnapshot
let root: Root
let container: HTMLElement
const read: string[] = []
const sent: Array<{ path: string; body: Record<string, unknown> }> = []
const made = (body: Record<string, unknown>) => ({
  id: 'hf_1',
  requestId: body.requestId,
  sourceSessionId: 'peer-chat',
  targetSessionId: 'code-9',
  target: { kind: 'new-session', projectId: 'work' },
  status: 'started',
  returnScope: 'summary',
  direct: true,
  requirements: body.requirements,
  locale: 'zh-CN',
  createdAt: at,
  updatedAt: at,
})
const detailOf = (summary: TaskSummary) =>
  ({
    summary,
    messages: [
      { id: 'u1', role: 'user', text: '为什么一直重连？', turnId: 't1', createdAt: at },
      { id: 'a1', role: 'assistant', text: '重试没有上限。', turnId: 't1', createdAt: at },
    ],
    approvals: [],
    liveText: '',
    cursor: 2,
    sync: { instanceId: 'host', revision: 1 },
  }) as unknown as TaskDetail
let dispatchCard: object
const card = {
  basis: 'a'.repeat(64),
  review: {
    catalog: { defaultHarnessId: 'standard', harnesses: [{ id: 'standard', label: 'Standard', models: [], permissions: [], efforts: [] }] },
    tasks: [
      {
        id: 'code-0',
        project: '重连',
        goal: '',
        worktree: false,
        worktreeSupported: true,
        returnScope: 'summary',
        roles: [{ id: 'worker', name: 'worker', profile: { harnessId: 'standard' } }],
      },
    ],
    canRemember: true,
  },
}

function Page() {
  const harness = useHarness(false, { api: pageApi })
  return harness.snapshot ? createElement(AuthenticatedShell, { harness, snapshot: harness.snapshot }) : null
}
const settle = async () => {
  for (let round = 0; round < 6; round++) await act(async () => new Promise(resolve => setTimeout(resolve, 10)))
}
const press = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  await act(async () => (element as HTMLElement).click())
  await act(async () => vi.dynamicImportSettled())
  await settle()
}
const open = async (next: AppSnapshot) => {
  snapshot = next
  sessionStorage.setItem(`latch.selected.${location.origin}.${next.device.id}`, 'code-1')
  await act(async () => root.render(createElement(Page)))
  await settle()
  await act(async () => vi.dynamicImportSettled())
  await act(async () => stream.open())
  await settle()
}
const refresh = async (extra: Partial<AppSnapshot>) => {
  snapshot = { ...snapshot, revision: snapshot.revision! + 1, ...extra }
  const { instanceId, revision } = snapshot
  await act(async () => stream.event({ event: 'refresh', data: JSON.stringify({ type: 'refresh', instanceId, revision }) }))
  await settle()
}
/** The menu opens in the top layer, which the test page does not have. A palette's farewell picture asks for it too, so it is there for the menu alone. */
const openMenu = async () => {
  const layer = HTMLElement.prototype
  Object.defineProperty(layer, 'showPopover', { configurable: true, value: () => {} })
  Object.defineProperty(layer, 'hidePopover', { configurable: true, value: () => {} })
  await press(byLabel(container, '会话操作'))
}
const byLabel = (scope: ParentNode, label: string) => scope.querySelector<HTMLElement>(`button[aria-label="${label}"]`)
const item = (words: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    row => row.querySelector('.ui-menu-item-label')?.textContent === words,
  )
const picker = () => document.querySelector<HTMLElement>('.agent-handoff-dialog')
const form = () => document.querySelector<HTMLElement>('.agent-dispatch-dialog')
const hintOf = (row: Element) => document.getElementById(row.getAttribute('aria-describedby')!)!.textContent
const write = async (text: string) => {
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-content')!)!
  await act(async () => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }))
}
/** The whole of the Agent's answer, as three presses on it select it. */
const selectReply = async () => {
  const body = container.querySelector('.transcript [data-message-id="a1"] .message-text')!
  await act(async () => document.getSelection()!.selectAllChildren(body))
}
const drafted = () => EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-content')!)!.state.doc.toString()

/** The card as an Agent that starts its tasks in a worktree, as they do unless it was set otherwise. */
const inWorktree = { ...card, review: { ...card.review, tasks: [{ ...card.review.tasks[0], worktree: true }] } }

describe('from the open session', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    ;(window as unknown as { happyDOM: { setViewport(size: object): void } }).happyDOM.setViewport({ width: 1600, height: 1000 })
    setLocale('zh-CN')
    setPreference('sidebarLens', 'projects')
    setPreference('workView', 'chat')
    setPreference('classicNavigation', false)
    read.length = 0
    sent.length = 0
    dispatchCard = card
    window.latchShell = { kind: 'electron', platform: 'darwin', devMode: true }
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init: RequestInit = {}) => {
        const path = url.replace('/link/api/', '')
        if ((init.method ?? 'GET') !== 'GET') {
          if (!/^custom-agents\/[^/]+\/dispatch$/u.test(path)) return new Promise<Response>(() => {})
          const body = JSON.parse(String(init.body)) as Record<string, unknown>
          sent.push({ path, body })
          return Promise.resolve(Response.json(made(body)))
        }
        read.push(path)
        if (path.startsWith('snapshot')) return Promise.resolve(Response.json(snapshot))
        if (/^custom-agents\/[^/]+\/dispatch\?/u.test(path)) return Promise.resolve(Response.json(dispatchCard))
        const task = snapshot.tasks.find(row => row.id === /^tasks\/([^/?]+)(?:\?.*)?$/u.exec(path)?.[1])
        if (task) return Promise.resolve(Response.json(detailOf(task)))
        return new Promise<Response>(() => {})
      }),
    )
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    localStorage.clear()
    sessionStorage.clear()
    delete window.latchShell
    // As the app does when the person signs out or the device's rights change: this window forgets what it handed over.
    bindAllAuthorities('device')
    bindAllAuthorities(null)
    vi.unstubAllGlobals()
    for (const key of ['showPopover', 'hidePopover']) Reflect.deleteProperty(HTMLElement.prototype, key)
  })

  it('hands what is written there to the Agent chosen, and says in both places where the work went', async () => {
    await open(snapshotOf())
    await write('改成指数退避')
    await openMenu()
    await press(item('交给 Agent…'))
    const rows = () => [...picker()!.querySelectorAll<HTMLElement>('[data-agent-taker]')]
    expect(rows().map(row => row.querySelector('strong')!.textContent)).toEqual(['研发统筹', '评审', '资料'])
    expect(rows().map(row => row.querySelector('.item-pick-meta')?.textContent)).toEqual(['统筹', '默认项目', undefined])
    // What it means stands in the hint of each choice, with nothing printed over the list.
    expect(hintOf(rows()[1]!)).toBe('只带去下一步里写的说明，这个会话照常保留。')
    expect(picker()!.querySelector('p')).toBeNull()
    // The keys start on the closest Agent.
    expect(document.activeElement).toBe(rows()[0])

    rows()[1]!.focus()
    await press(rows()[1])
    expect(form()!.querySelector('.ui-dialog-title')!.textContent).toBe('派活给 评审')
    expect(form()!.querySelector<HTMLSelectElement>('select[aria-label="项目"]')!.value).toBe('work')
    expect(read).toContain(`custom-agents/${PEER}/dispatch?projectId=work`)
    const goal = '改成指数退避\n\n来自代码会话「修复重连」（分支 fix/reconnect）。'
    expect(form()!.querySelector('textarea')!.value).toBe(goal)

    // Leaving the form leads back to who takes over, with nothing started.
    await press([...form()!.querySelectorAll('button')].find(row => row.textContent === '取消'))
    expect(form()).toBeNull()
    expect(document.activeElement).toBe(rows()[1])
    expect(sent).toEqual([])

    await press(rows()[1])
    await press(form()!.querySelector('button[data-variant="primary"]'))
    expect(sent).toEqual([
      { path: `custom-agents/${PEER}/dispatch`, body: expect.objectContaining({ projectId: 'work', requirements: goal }) as never },
    ])
    expect(form()).toBeNull()
    expect(picker()).toBeNull()
    // What was written stays: the task took a copy, and this session is still theirs to go on with.
    expect(drafted()).toBe('改成指数退避')

    const line = () => container.querySelector<HTMLElement>('[data-direct-dispatch="hf_1"]')
    expect(line()!.textContent).toBe('已交给 评审改成指数退避代码会话在做')
    await refresh({
      tasks: [...snapshot.tasks, code({ id: 'code-9', title: '改成指数退避' })],
      handoffs: [
        {
          id: 'hf_1',
          sourceSessionId: 'peer-chat',
          targetSessionId: 'code-9',
          status: 'returned',
          returnScope: 'summary',
          agentDispatched: true,
          direct: true,
          updatedAt: at,
        },
      ],
    })
    expect(line()!.textContent).toContain('已交回')
    await press(line()!.querySelector('button'))
    expect(sessionStorage.getItem(`latch.selected.${location.origin}.${snapshot.device.id}`)).toBe('code-9')
    // It belongs to the session it was handed over from, not to the task.
    expect(line()).toBeNull()
  })

  it('says that uncommitted changes stay behind while the task is set to start in a worktree', async () => {
    const stays = '任务在独立工作树里开始，只看得到已提交的内容和这里写的说明，没提交的改动带不过去。'
    dispatchCard = inWorktree
    await open(snapshotOf())
    await openMenu()
    await press(item('交给 Agent…'))
    expect(picker()!.textContent).not.toContain('没提交的改动')
    await press(picker()!.querySelector('[data-agent-taker]'))
    expect(form()!.textContent).toContain(stays)
    // In the project's own folder the task finds them.
    await press(form()!.querySelector('.dispatch-settings'))
    await press([...form()!.querySelectorAll('label')].find(row => row.textContent === '独立工作树')?.control)
    expect(form()!.textContent).not.toContain(stays)
    await press(byLabel(form()!, '关闭'))
    await press(byLabel(picker()!, '关闭'))

    // Those of a session with a worktree of its own are there, wherever the task starts.
    const [first, ...others] = snapshot.tasks
    const apart = (task: TaskSummary) => (task.id === 'code-1' ? { ...task, worktree: { branch: 'fix/reconnect' } } : task)
    await refresh({ tasks: [apart(first!), ...others.map(apart)] as TaskSummary[] })
    await openMenu()
    await press(item('交给 Agent…'))
    expect(hintOf(picker()!.querySelector('[data-agent-taker]')!)).toContain('没提交的改动也留在它的工作树里。')
    await press(picker()!.querySelector('[data-agent-taker]'))
    expect(form()!.textContent).not.toContain(stays)
  })

  it('greys the Agents that have to wait, with the reason, and takes no press on them', async () => {
    const agents = [agent(PEER, '评审', { available: false, unavailableReason: 'Harness 未安装' }), agent(QUIET, '资料')]
    await open(snapshotOf({ customAgents: agents, projectCoordinators: [] }))
    await openMenu()
    await press(item('交给 Agent…'))
    const waiting = picker()!.querySelector<HTMLElement>(`[data-agent-taker="${PEER}"]`)!
    expect(waiting.getAttribute('aria-disabled')).toBe('true')
    expect(waiting.textContent).toContain('Harness 未安装')
    expect(waiting.hasAttribute('aria-describedby')).toBe(false)
    await press(waiting)
    expect(form()).toBeNull()
    await press(picker()!.querySelector(`[data-agent-taker="${QUIET}"]`))
    expect(form()!.querySelector('textarea')!.value).toBe('接着做代码会话「修复重连」里的工作（分支 fix/reconnect）。')
  })

  it('takes along what was selected in the conversation, though the menu took the selection away', async () => {
    await open(snapshotOf())
    await selectReply()
    await openMenu()
    await act(async () => document.getSelection()!.removeAllRanges())
    await press(item('交给 Agent…'))
    await press(picker()!.querySelector('[data-agent-taker]'))
    expect(form()!.querySelector('textarea')!.value).toBe(
      '接着做代码会话「修复重连」里的工作（分支 fix/reconnect）。\n\n对话里选中的内容：\n> 重试没有上限。',
    )
  })

  it('leaves behind what was selected before the person went on to write', async () => {
    await open(snapshotOf())
    await selectReply()
    await act(async () => document.getSelection()!.removeAllRanges())
    await write('改成指数退避')
    await openMenu()
    await press(item('交给 Agent…'))
    await press(picker()!.querySelector('[data-agent-taker]'))
    expect(form()!.querySelector('textarea')!.value).toBe('改成指数退避\n\n来自代码会话「修复重连」（分支 fix/reconnect）。')
  })

  it('is in the command palette too, for the session in front alone', async () => {
    await open(snapshotOf())
    const palette = async () => {
      await press(byLabel(container.querySelector('.rail-commands')!, '搜索'))
      const input = document.querySelector<HTMLInputElement>('dialog input')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '交给')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await settle()
      return [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(row => row.textContent?.includes('把当前会话交给 Agent'))
    }
    await press(await palette())
    expect(picker()).not.toBeNull()
    await press(byLabel(picker()!, '关闭'))
    expect(picker()).toBeNull()
    expect(container.querySelector('[data-direct-dispatch]')).toBeNull()
  })

  it('is not offered to a device that cannot run', async () => {
    await open(snapshotOf({}, { scopes: ['view'] }))
    await openMenu()
    expect(document.querySelector('[role="menuitem"]')).not.toBeNull()
    expect(item('交给 Agent…')).toBeUndefined()
  })

  it('offers 派活 in the quick chat beside it, on the project of the session', async () => {
    await open(snapshotOf())
    await press(byLabel(container, '同事快聊') ?? [...container.querySelectorAll('button')].find(row => row.textContent === '同事快聊'))
    const pane = () => document.querySelector<HTMLElement>('.quick-chat')
    const peer = () => pane()!.querySelector('.qc-identity strong')!.textContent
    await press([...pane()!.querySelectorAll<HTMLElement>('.qc-peers button')].find(row => row.textContent === '资料'))
    expect(peer()).toBe('资料')
    const input = pane()!.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '查一下退避算法')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await press(byLabel(pane()!, '派活'))
    expect(form()!.querySelector<HTMLSelectElement>('select[aria-label="项目"]')!.value).toBe('work')
    expect(form()!.querySelector('textarea')!.value).toBe('查一下退避算法')
    // Its keys are its own: Esc there leaves the chat behind it alone.
    await act(async () =>
      form()!
        .querySelector('textarea')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
    )
    expect(pane()).not.toBeNull()
    // The Host may hold its Agents back while one is written. The chat, and the form in it, stay.
    const { customAgents } = snapshot
    await refresh({ customAgents: undefined })
    expect(form()).not.toBeNull()
    await refresh({ customAgents })
    await press(form()!.querySelector('button[data-variant="primary"]'))
    expect(sent.map(({ path, body }) => [path, body.projectId, body.requirements])).toEqual([
      [`custom-agents/${QUIET}/dispatch`, 'work', '查一下退避算法'],
    ])
    expect(form()).toBeNull()
    expect(peer()).toBe('资料')
    expect(pane()!.querySelector('textarea')!.value).toBe('')
  })
})
