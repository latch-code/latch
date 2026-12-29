// @vitest-environment happy-dom
// A project's page in the real shell over one Host, with only the network stood in for.
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, ProjectCoordinatorDetail, ProjectCoordinatorSummary, TaskSummary } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import type { EventStreamHandlers } from '../src/core/eventStream.ts'
import { setLocale } from '../src/core/i18n.ts'
import { useHarness } from '../src/core/useHarness.ts'
import { setPreference } from '../src/preferences.ts'
import { AuthenticatedShell } from '../src/shell/AuthenticatedShell.tsx'

/** The page's change stream, answered once the page is drawn. */
const stream = vi.hoisted(() => ({ open: () => {} }))
vi.mock('../src/core/eventStream.ts', async original => ({
  ...(await original<typeof import('../src/core/eventStream.ts')>()),
  connectEventStream: (_url: string, handlers: EventStreamHandlers) => {
    stream.open = handlers.onOpen
    return { open: true, close() {}, reconnect() {}, repair: () => false, suspend() {}, deferReconnect() {} }
  },
}))

const at = '2026-12-28T00:00:00.000Z'
const LEAD = 'agt_00000000-0000-4000-8000-000000000001'
const PEER = 'agt_00000000-0000-4000-8000-000000000002'
const agent = (id: string, name: string, extra: object = {}) => ({
  id,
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
const chat = (id: string, owner: string): TaskSummary =>
  ({ id, title: id, status: 'idle', harnessId: 'standard', updatedAt: at, agent: { customAgentId: owner } }) as TaskSummary
const coordinator = {
  agentId: LEAD,
  name: '研发统筹',
  sharePersonalMemory: false,
  dispatchMode: 'defaults',
  canDispatch: true,
} satisfies ProjectCoordinatorSummary['coordinator']
const summary = (extra: Partial<ProjectCoordinatorSummary> = {}): ProjectCoordinatorSummary => ({
  projectId: 'work',
  revision: 1,
  milestone: 1,
  memoryCount: 0,
  ...extra,
})

const snapshotOf = (extra: object = {}, scopes = ['view', 'run'], dataScope = 'all') =>
  ({
    instanceId: 'host',
    host: { hostId: 'a'.repeat(52), devMode: false, presence: { status: 'unavailable' }, tls: null },
    demo: true,
    hostName: 'mac',
    revision: 1,
    tasksComplete: true,
    approvals: [],
    customAgents: [agent(PEER, '评审', { defaultProjectId: 'work' }), agent(LEAD, '研发统筹', { defaultProjectId: 'docs' })],
    tasks: [
      chat('lead-chat', LEAD),
      chat('peer-chat', PEER),
      {
        id: 'code-1',
        title: '修复重连',
        status: 'running',
        harnessId: 'standard',
        updatedAt: at,
        workspaceId: 'work',
        board: { card: true, group: 'running' },
      },
    ],
    handoffs: [
      {
        id: 'hf_1',
        sourceSessionId: 'peer-chat',
        targetSessionId: 'code-1',
        status: 'started',
        returnScope: 'summary',
        agentDispatched: true,
        updatedAt: at,
      },
    ],
    agentChats: { [LEAD]: { state: 'ready', sessionId: 'lead-chat' }, [PEER]: { state: 'ready', sessionId: 'peer-chat' } },
    agentRooms: [{ id: 'room-1', title: '发布讨论', workspaceId: 'work', memberIds: [LEAD, PEER], revision: 1, updatedAt: at }],
    projectCoordinators: [summary({ coordinator })],
    catalog: {
      features: {
        messageIdentity: true,
        customAgents: true,
        singleAgentChat: true,
        agentDirectDispatch: true,
        agentRooms: true,
        projectCoordinators: true,
        projectGovernance: true,
        workItems: true,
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

let snapshot: AppSnapshot
let root: Root
let container: HTMLElement
const read: string[] = []

function Page() {
  const harness = useHarness(false, { api: pageApi })
  return harness.snapshot ? createElement(AuthenticatedShell, { harness, snapshot: harness.snapshot }) : null
}
const settle = async () => {
  for (let round = 0; round < 6; round++) await act(async () => new Promise(resolve => setTimeout(resolve, 10)))
}
const named = (scope: ParentNode, name: string | RegExp) =>
  [...scope.querySelectorAll<HTMLElement>('button')].find(item => {
    const label = item.getAttribute('aria-label') ?? item.textContent ?? ''
    return typeof name === 'string' ? label === name : name.test(label)
  })
const press = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  await act(async () => (element as HTMLElement).click())
  await settle()
}
const open = async (next: AppSnapshot) => {
  snapshot = next
  await act(async () => root.render(createElement(Page)))
  await settle()
  await act(async () => vi.dynamicImportSettled())
  await act(async () => stream.open())
  await settle()
  await press(named(container, '打开项目 重连'))
  await act(async () => vi.dynamicImportSettled())
  await settle()
}
const nav = () => container.querySelector<HTMLElement>('.pj-facets')!
const facets = () => [...nav().querySelectorAll<HTMLElement>(':scope > button')]
/** The facet drawn as the open one: a toggle that is pressed, or 更多, which opens a menu and only looks it. */
const pressed = () => facets().flatMap(item => (item.matches('[aria-pressed="true"], [data-active]') ? [item.textContent] : []))
const more = () => facets().at(-1)!
const folded = (name: string) =>
  [...nav().querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.dataset.label === name)
const dialog = () => document.querySelector<HTMLElement>('.pj-dialog')
const roster = () => container.querySelector<HTMLElement>('.pj-agents')

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setLocale('zh-CN')
  setPreference('sidebarLens', 'projects')
  setPreference('workView', 'chat')
  setPreference('classicNavigation', false)
  read.length = 0
  window.latchShell = { kind: 'electron', platform: 'darwin', devMode: true }
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit = {}) => {
      if ((init.method ?? 'GET') !== 'GET') return new Promise<Response>(() => {})
      const path = url.replace('/link/api/', '')
      read.push(path)
      if (path.startsWith('snapshot')) return Promise.resolve(Response.json(snapshot))
      if (path.startsWith('workspaces/work/coordinator')) {
        const row = snapshot.projectCoordinators?.find(item => item.projectId === 'work') ?? summary({ revision: 0 })
        return Promise.resolve(Response.json({ ...row, memories: [], history: [], messages: [] } satisfies ProjectCoordinatorDetail))
      }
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
  vi.unstubAllGlobals()
})

it('keeps three facets in sight and opens the others from 更多, which then names the one that is open', async () => {
  await open(snapshotOf())
  expect(facets().map(item => item.textContent)).toEqual(['总览', '聊天室', '任务1', '更多'])
  expect(pressed()).toEqual(['总览'])
  expect(more().getAttribute('aria-haspopup')).toBe('menu')
  expect(more().hasAttribute('aria-description')).toBe(false)
  expect([...nav().querySelectorAll<HTMLElement>('[role="menuitemradio"]')].map(item => item.dataset.label)).toEqual([
    '验收',
    '环境与治理',
    '约定',
  ])

  await press(folded('环境与治理'))
  const page = () => dialog()?.querySelector('.pj-tabs [aria-pressed="true"]')?.textContent
  expect(page()).toBe('环境与治理')
  expect(pressed()).toEqual(['更多 · 环境与治理'])
  expect(more().hasAttribute('aria-pressed')).toBe(false)
  expect(folded('环境与治理')!.getAttribute('aria-checked')).toBe('true')
  await press(named(dialog()!, '目标与记忆'))
  expect(pressed()).toEqual(['更多 · 约定'])
  await press(named(dialog()!, '关闭'))
  expect(pressed()).toEqual(['总览'])

  await press(folded('约定'))
  expect(page()).toBe('目标与记忆')
  await press(named(dialog()!, '关闭'))

  await press(folded('验收'))
  expect(pressed()).toEqual(['更多 · 验收'])
  expect(document.querySelector('.pj-panel')).not.toBeNull()
  await press(facets().find(item => item.textContent?.startsWith('任务')))
  expect(pressed()).toEqual(['任务1'])
})

it('carries what waits in a folded facet on 更多 and on its row', async () => {
  await open(snapshotOf({ projectCoordinators: [summary({ coordinator, governancePending: true })] }))
  const words = '治理设置有提醒需要你处理'
  expect(more().getAttribute('aria-description')).toBe(words)
  expect(more().querySelector('.space-dot')).not.toBeNull()
  expect(folded('环境与治理')!.querySelector('.ui-menu-item-label')!.textContent).toBe('环境与治理' + words)
  expect(folded('约定')!.querySelector('.space-dot')).toBeNull()
  // The count beside the project's name still leads straight there.
  await press(container.querySelector('.sidebar .project-jump'))
  expect(pressed()).toEqual(['更多 · 环境与治理'])
})

it('keeps the number of deliveries to check in sight while their facet is folded', async () => {
  const base = snapshotOf()
  const ready = (id: string) =>
    ({ ...base.tasks[2]!, id, title: id, status: 'idle', board: { card: true, group: 'deliver' } }) as TaskSummary
  const tasks = [...base.tasks, ready('ready-1'), ready('ready-2')]
  await open({ ...base, tasks, projectCoordinators: [summary({ coordinator, governancePending: true })] })
  expect(facets().map(item => item.textContent)).toEqual(['总览', '聊天室', '任务3', '更多2'])
  expect(more().getAttribute('aria-description')).toBe('验收 2 项 · 治理设置有提醒需要你处理')
  expect(folded('验收')!.textContent).toContain('2')
  await press(folded('验收'))
  expect(pressed()).toEqual(['更多 · 验收2'])
})

it('lists the Agents of the project, talks to each where this device can and hands one a task here', async () => {
  await open(snapshotOf())
  const fold = () => roster()!.querySelector<HTMLElement>('.ui-fold-header')!
  // Shut, one line names them all.
  expect(fold().getAttribute('aria-expanded')).toBe('false')
  expect(fold().textContent).toBe('在这里的 Agent 2研发统筹 · 评审')
  await press(fold())
  const rows = () => [...roster()!.querySelectorAll<HTMLElement>('[data-project-agent]')]
  expect(rows().map(row => row.querySelector('.pj-agent-ties')!.textContent)).toEqual(['统筹 · 聊天室成员', '进行中 1 个任务 · 默认项目'])
  expect(rows()[1]!.querySelector('.pj-agent-duty')!.textContent).toBe('评审的职责')
  // Two words at most beside a name. The tooltip holds the rest and says what a press does.
  expect(document.getElementById(rows()[1]!.getAttribute('aria-describedby')!)!.textContent).toBe(
    '同事快聊（进行中 1 个任务、默认项目、聊天室成员）',
  )

  await press(rows()[0])
  expect(document.activeElement).toBe(container.querySelector('.pj-prompt'))
  await press(rows()[1])
  await act(async () => vi.dynamicImportSettled())
  await settle()
  expect(document.querySelector('.quick-chat .qc-identity strong')?.textContent).toBe('评审')

  await press(named(roster()!, '派活给 研发统筹'))
  const panel = document.querySelector<HTMLElement>('.agent-dispatch-dialog')!
  // Away from the Agent's own page, the panel says whose task it is.
  expect(panel.querySelector('.ui-dialog-title')!.textContent).toBe('派活给 研发统筹')
  expect(panel.querySelector<HTMLSelectElement>('select[aria-label="项目"]')!.value).toBe('work')
  expect(read).toContain(`custom-agents/${LEAD}/dispatch?projectId=work`)
})

it('offers what the Agent’s own page offers for a task here, and takes a plan to its chat', async () => {
  const role = (id: string, name: string) => ({ id, name })
  const teamPresets = [
    { id: 'tpr_' + 'a'.repeat(22), revision: 1, name: '修复组', splitWay: 'agent', roles: [role('rol_1', '实现'), role('rol_2', '验证')] },
  ]
  const base = snapshotOf()
  const catalog = { ...base.catalog, features: { ...base.catalog!.features, teamPresets: true } }
  // One has a chat to put the plan in, the other has yet to be talked with.
  await open({ ...base, catalog, teamPresets, agentChats: { ...base.agentChats, [PEER]: { state: 'empty' } } } as unknown as AppSnapshot)
  const panel = () => document.querySelector<HTMLElement>('.agent-dispatch-dialog')
  const plan = async (name: string, goal: string) => {
    if (roster()!.querySelector('.ui-fold-header')!.getAttribute('aria-expanded') === 'false')
      await press(roster()!.querySelector('.ui-fold-header'))
    await press(named(roster()!, '派活给 ' + name))
    expect(panel()!.querySelector('.ui-dialog-title')!.textContent).toBe('派活给 ' + name)
    expect([...panel()!.querySelector<HTMLSelectElement>('select[aria-label="派活方式"]')!.options].map(item => item.textContent)).toEqual([
      '单个任务',
      '修复组',
    ])
    const field = panel()!.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, goal)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await press(named(panel()!, '让它先规划'))
    await act(async () => vi.dynamicImportSettled())
    await settle()
    // It leaves the project for that Agent's chat, where the plan waits to be sent.
    expect([panel(), roster()]).toEqual([null, null])
    const input = [...container.querySelectorAll('.cm-content')].find(item => !item.closest('[hidden], [inert]'))
    expect(input!.textContent).toMatch(new RegExp(`^项目 重连单个任务.*${goal}$`, 'u'))
  }
  await plan('研发统筹', '修复重连')
  await press(named(container, '打开项目 重连'))
  await plan('评审', '核对改动')
})

it('opens the page of an Agent that works on another computer, and offers no 派活 to a device that cannot run', async () => {
  const away = { workComputer: { hostId: 'b'.repeat(52), agentId: PEER }, defaultProjectId: 'work' }
  const agentChats = { [LEAD]: { state: 'ready', sessionId: 'lead-chat' } }
  await open(snapshotOf({ customAgents: [agent(PEER, '评审', away), agent(LEAD, '研发统筹')], handoffs: [], agentChats }, ['view']))
  await press(roster()!.querySelector('.ui-fold-header'))
  expect([...roster()!.querySelectorAll('.pj-agent > .ui-button')]).toEqual([])
  const row = roster()!.querySelector<HTMLElement>(`[data-project-agent="${PEER}"]`)!
  // This project is not on that computer, so its default project says nothing here.
  expect(document.getElementById(row.getAttribute('aria-describedby')!)!.textContent).toBe('打开它的页面（聊天室成员）')
  await press(row)
  expect(container.querySelector('.agents-page:not([hidden])')).not.toBeNull()
  expect(roster()).toBeNull()
  // The way back brings the rows as they were left.
  await press(named(container, '后退'))
  expect(roster()!.querySelector('.ui-fold-header')!.getAttribute('aria-expanded')).toBe('true')
})

it('names the levels of 派活 as the Agent’s own settings do, in the coordinator settings alone', async () => {
  await open(snapshotOf())
  const head = container.querySelector<HTMLElement>('.pj-head')!
  expect(named(head, '项目统筹与记忆')!.textContent).toBe('研发统筹')
  await press(named(head, '项目统筹与记忆'))
  const level = dialog()!.querySelector<HTMLSelectElement>('select')!
  expect(level.getAttribute('aria-label')).toBe('派活权限')
  expect([...level.options].map(option => [option.value, option.textContent])).toEqual([
    ['always', '先给我看'],
    ['smart', '熟活直接做'],
    ['defaults', '放手做'],
  ])
  expect(level.value).toBe('defaults')
})

it('says in one line that no Agent is here, and shows nothing to a device that may not read Agents', async () => {
  const bare = { agentRooms: [], projectCoordinators: [], handoffs: [], customAgents: [agent(LEAD, '研发统筹')] }
  await open(snapshotOf(bare))
  expect(roster()!.querySelector('.ui-empty')!.textContent).toBe('还没有 Agent 在这个项目里。派活时选这个项目，或指定一位统筹。指定统筹')
  // One way to it on the page, not two.
  expect(container.querySelectorAll('.pj-assign')).toHaveLength(0)
  await press(named(roster()!, '指定统筹'))
  expect(dialog()!.querySelector('.pj-tabs [aria-pressed="true"]')!.textContent).toBe('统筹')

  await act(async () => root.unmount())
  root = createRoot(container)
  const { customAgents: _, agentRooms: _rooms, ...files } = snapshotOf({}, ['view', 'run'], 'files')
  await open(files as AppSnapshot)
  expect(facets().at(-1)!.textContent).toBe('更多')
  expect(roster()).toBeNull()
})
