// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AppSnapshot,
  CustomAgentSummary,
  Handoff,
  HostCatalog,
  PersonDispatchCard,
  TaskSummary,
  TeamPreset,
  WorkspaceInfo,
} from '@latch-code/protocol'
import { AgentDispatch } from '../src/agents/AgentDispatch.tsx'
import { AgentSessions, DispatchEntry as TasksPageEntry } from '../src/agents/AgentSessions.tsx'
import { DispatchEntry } from '../src/agents/DispatchEntry.tsx'
import { defaultDispatchProject, directDispatch, draftTask, taskProblem } from '../src/agents/directDispatch.ts'
import { dispatchDraft } from '../src/composer/dispatchDraft.ts'
import { ApiError, ApiTimeoutError } from '../src/core/api.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import { setLocale } from '../src/core/i18n.ts'
import { describeFailure } from '../src/core/securityCopy.ts'
import { DirectDispatchLine } from '../src/handoffs/DirectDispatchLine.tsx'
import { retryBody } from '../src/handoffs/model.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import type { AgentCodeSession } from '../src/agents/workbench.ts'
import { agentSnapshot } from './agentSnapshot.ts'
import { fakeHostApi } from './host-api.ts'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const owner = 'agt_88366f51-6e6d-45a1-ac21-12a86b5d9b11'
const at = '2026-12-28T09:00:00.000Z'
const path = `custom-agents/${owner}/dispatch`
const GOAL = '修复重试计时'
const api = fakeHostApi('a'.repeat(52))
let root: Root
let container: HTMLDivElement

const project = (id: string, extra: Partial<WorkspaceInfo> = {}) => ({ id, name: id, path: `/work/${id}`, ...extra }) as WorkspaceInfo
const agent = (extra: Partial<CustomAgentSummary> = {}) =>
  ({
    id: owner,
    name: 'Coordinator',
    harnessId: 'standard',
    mode: 'agent',
    available: true,
    canDispatchCode: true,
    defaultProjectId: 'shop',
    ...extra,
  }) as CustomAgentSummary
const chat = (extra: Partial<TaskSummary> = {}): TaskSummary => ({
  id: 'chat',
  title: 'Coordinator',
  status: 'idle',
  harnessId: 'standard',
  updatedAt: at,
  agent: { customAgentId: owner } as TaskSummary['agent'],
  ...extra,
})

interface Setup {
  agent?: Partial<CustomAgentSummary>
  chat?: Partial<TaskSummary> | null
  snapshot?: Partial<AppSnapshot>
  catalog?: Partial<HostCatalog>
  scopes?: Array<'view' | 'run'>
  connection?: ShellState['connection']
}
function shellOf(setup: Setup = {}) {
  const scopes = setup.scopes ?? ['view', 'run']
  const base = agentSnapshot(scopes)
  const catalog = {
    workspaces: [project('shop'), project('docs')],
    harnesses: [{ id: 'standard', skills: 'server' }],
    features: { singleAgentChat: true, agentDirectDispatch: true, teamPresets: true },
    ...setup.catalog,
  } as unknown as HostCatalog
  const spies = { fillAgentDraft: vi.fn(), setToast: vi.fn(), refresh: vi.fn() }
  const shell = {
    snapshot: {
      ...base,
      device: { ...base.device, id: 'dev_' + 'a'.repeat(22) },
      catalog,
      tasks: setup.chat === null ? [] : [chat(setup.chat)],
      customAgents: [agent(setup.agent)],
      agentChats: { [owner]: setup.chat === null ? { state: 'empty' } : { state: 'ready', sessionId: 'chat' } },
      ...setup.snapshot,
    },
    catalog,
    access: { scopes: new Set(scopes) },
    connection: setup.connection ?? 'connected',
    ...spies,
  } as unknown as ShellState
  return { shell, ...spies }
}

const card = (basis = 'a'.repeat(64)): PersonDispatchCard => ({
  basis,
  review: {
    catalog: {
      defaultHarnessId: 'standard',
      harnesses: [
        {
          id: 'standard',
          label: 'Standard',
          models: [{ id: 'm1', label: 'Model A' }],
          permissions: [{ id: 'ask', label: 'Ask' }],
          efforts: [],
        },
      ],
    },
    tasks: [
      {
        id: 'code-0',
        project: 'shop',
        goal: '',
        worktree: true,
        worktreeSupported: true,
        returnScope: 'summary',
        roles: [{ id: 'worker', name: 'worker', profile: { harnessId: 'standard' } }],
      },
    ],
    canRemember: true,
  },
})
const started = (extra: Partial<Handoff> = {}) =>
  ({
    id: 'hf_1',
    requestId: 'request-1',
    sourceSessionId: 'chat',
    targetSessionId: 'code-1',
    status: 'started',
    direct: true,
    requirements: GOAL,
    createdAt: at,
    updatedAt: at,
    ...extra,
  }) as Handoff

/** A refusal as the page's API client words it. */
const refusal = (status: number, code: string) => new ApiError(status, code, describeFailure(status, code))
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent) === name)
const click = (name: string, within?: ParentNode) =>
  act(async () => {
    const target = button(name, within)
    if (!target) throw new Error(`No button ${name}: ${document.body.textContent}`)
    target.click()
  })
const type = (label: string, value: string) =>
  act(async () => {
    const field = [...document.querySelectorAll('textarea')].find(
      item => item.getAttribute('aria-label') === label || item.labels?.[0]?.textContent?.includes(label),
    )
    if (!field) throw new Error(`No field ${label}`)
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
const fields = () => [...document.querySelectorAll('textarea')].map(item => item.value)
const dialog = () => document.querySelector('.agent-dispatch-dialog')
const posts = () => api.mock.calls.filter(call => (call[1] as { method?: string } | undefined)?.method === 'POST')
const blocked = (name: string) => button(name)?.getAttribute('aria-disabled') === 'true'

const show = (element: Parameters<typeof createElement>[0], props: Record<string, unknown>) =>
  act(async () => root.render(createElement(HostScope, { api, children: createElement(element, props) })))
const form = async (setup: Setup = {}, props: Record<string, unknown> = {}) => {
  const made = { ...shellOf(setup), onClose: vi.fn() }
  await show(AgentDispatch as never, { shell: made.shell, owner, blocked: false, onClose: made.onClose, ...props })
  return made
}

beforeEach(() => {
  setLocale('zh-CN')
  localStorage.clear()
  api.mockReset()
  api.mockImplementation(
    async (_path, init) => ((init as { method?: string } | undefined)?.method === 'POST' ? started() : card()) as never,
  )
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  localStorage.clear()
})

describe('who is offered 派活', () => {
  it('shows it only where this device could ever start a task for this Agent, and says why it has to wait', () => {
    const access = (setup: Setup = {}) => directDispatch(shellOf(setup).shell, owner)
    expect(access()).toEqual({})
    // A reply under way is no reason to wait.
    expect(access({ chat: { status: 'running' } })).toEqual({})
    for (const never of [
      { agent: { canDispatchCode: false } },
      { agent: { mode: 'chat' } },
      { agent: { harnessId: 'other' } },
      { agent: { workComputer: { hostId: 'b'.repeat(52), agentId: owner } } },
      { catalog: { features: { singleAgentChat: true } } },
      { catalog: { workspaces: [] } },
      { catalog: { workspaces: [project('default'), project('gone', { unavailable: 'Folder is gone' })] } },
      { scopes: ['view'] },
      { snapshot: { device: { ...agentSnapshot().device, dataScope: 'files' } } },
    ] as Setup[])
      expect(access(never), JSON.stringify(never)).toBeUndefined()
    // Nobody has talked with it yet: its chat begins with the task.
    expect(access({ chat: null })).toEqual({})
    const slot = (value: unknown) => access({ chat: null, snapshot: { agentChats: { [owner]: value } } as Partial<AppSnapshot> })
    for (const unconfirmed of [undefined, { state: 'starting' }]) expect(slot(unconfirmed)?.reason).toContain('正在确认它的主对话')
    expect(slot({ state: 'empty', carryContextFrom: 'before', history: [] })?.reason).toContain('先和它说一句话接上之前的对话')
    expect(access({ chat: null, agent: { available: false, unavailableReason: 'Harness 未安装' } })?.reason).toBe('Harness 未安装')
    expect(access({ chat: null, connection: 'offline' })?.reason).toBeTruthy()
    expect(access({ chat: { archived: true } })?.reason).toContain('主对话不能接收新任务')
    expect(access({ chat: { permissionDrift: true } as Partial<TaskSummary> })?.reason).toContain('主对话不能接收新任务')
    expect(access({ agent: { available: false, unavailableReason: 'Harness 未安装' } })?.reason).toBe('Harness 未安装')
    expect(access({ connection: 'offline' })?.reason).toBeTruthy()
  })

  it("starts from the Agent's project, then its newest task's, then the only one, and never guesses", () => {
    const pick = (setup: Setup) => defaultDispatchProject(shellOf(setup).shell, owner)
    const none = { defaultProjectId: undefined }
    expect(pick({})).toBe('shop')
    expect(pick({ agent: { defaultProjectId: 'gone' } })).toBe('')
    expect(pick({ agent: none })).toBe('')
    expect(pick({ agent: none, catalog: { workspaces: [project('default'), project('docs')] } })).toBe('docs')
    const code = (id: string, workspaceId: string, createdAt: string): TaskSummary => ({
      id,
      title: id,
      status: 'idle',
      harnessId: 'standard',
      workspaceId,
      createdAt,
      updatedAt: at,
    })
    const dispatched = (id: string) => ({
      id: `hf-${id}`,
      sourceSessionId: 'chat',
      targetSessionId: id,
      status: 'returned' as const,
      returnScope: 'summary' as const,
      agentDispatched: true as const,
      updatedAt: at,
    })
    const tasks = [chat(), code('old', 'shop', '2026-12-01T00:00:00.000Z'), code('new', 'docs', '2026-12-20T00:00:00.000Z')]
    expect(pick({ agent: none, snapshot: { tasks, handoffs: [dispatched('old'), dispatched('new')] } })).toBe('docs')
  })

  it('reads a whole task draft back into its fields, and anything else as the task itself', () => {
    expect(draftTask(`  ${GOAL}\n先看日志 `)).toEqual({ goal: `${GOAL}\n先看日志` })
    const draft = dispatchDraft({ locale: 'zh-CN', project: { id: 'docs', name: 'docs' }, goal: GOAL, acceptance: '测试通过' })
    expect(draftTask(draft)).toEqual({ goal: GOAL, acceptance: '测试通过', projectId: 'docs' })
    // Words after the draft are part of what was written, so nothing is dropped.
    expect(draftTask(`${draft}\n另外看看缓存`).goal).toContain('另外看看缓存')
  })

  it('says a task the Host would refuse for its words before the press', () => {
    expect(taskProblem(GOAL, '')).toEqual({})
    expect(taskProblem('字'.repeat(2_731), '').goal).toContain('8 KB')
    expect(taskProblem(GOAL, `sk-proj-${'x'.repeat(40)}`).acceptance).toContain('凭据')
  })
})

describe('派活 beside send', () => {
  const entry = async (props: Record<string, unknown> = {}, setup: Setup = {}) => {
    const made = { ...shellOf(setup), onStarted: vi.fn() }
    await show(DispatchEntry as never, { shell: made.shell, owner, draft: GOAL, attached: false, onStarted: made.onStarted, ...props })
    return made
  }

  it('starts what is typed in two presses, with the settings of the card and no message to the Agent', async () => {
    const { onStarted, setToast, fillAgentDraft } = await entry()
    expect(api).not.toHaveBeenCalled()
    await click('派活', container)
    expect(api.mock.calls[0]![0]).toBe(`${path}?projectId=shop`)
    expect(fields()[0]).toBe(GOAL)
    // One primary action, and no detour offered beside it.
    expect(dialog()!.querySelectorAll('button[data-variant="primary"]')).toHaveLength(1)
    expect(button('让它先规划')).toBeUndefined()
    await click('派活', dialog()!)
    expect(posts()).toHaveLength(1)
    expect(posts()[0]).toEqual([
      path,
      {
        method: 'POST',
        timeoutMs: 60_000,
        body: {
          requestId: expect.any(String),
          projectId: 'shop',
          requirements: GOAL,
          basis: 'a'.repeat(64),
          selection: {
            tasks: [
              { id: 'code-0', worktree: true, returnScope: 'summary', roles: [{ id: 'worker', profile: { harnessId: 'standard' } }] },
            ],
          },
        },
      },
    ])
    expect(onStarted).toHaveBeenCalledExactlyOnceWith(GOAL, 'chat')
    expect(setToast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tone: 'ok' }))
    expect(fillAgentDraft).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()
  })

  it('waits with its reason, and says what a task leaves behind', async () => {
    await entry({ reason: '先和它说一句话' })
    expect(blocked('派活')).toBe(true)
    await click('派活')
    expect(dialog()).toBeNull()
    await entry({ attached: true })
    await click('派活')
    expect(dialog()!.textContent).toContain('附件和引用的内容留在对话里')
  })

  it('keeps the words of a press without an answer apart from what was typed since', async () => {
    api.mockImplementation(async (_path, init) => {
      if ((init as { method?: string } | undefined)?.method === 'POST') throw new ApiTimeoutError()
      return card() as never
    })
    const { onStarted } = await entry()
    await click('派活', container)
    await click('派活', dialog()!)
    expect(dialog()!.textContent).toContain('结果未知')
    expect(button('派活', dialog()!)?.getAttribute('aria-disabled')).toBe('true')
    expect(onStarted).not.toHaveBeenCalled()
    await click('取消')

    // Another draft, opened while the first is still unknown: it shows the first and starts nothing of its own.
    await show(DispatchEntry as never, { shell: shellOf().shell, owner, draft: '写一份说明', attached: false, onStarted })
    await click('派活', container)
    expect(fields()[0]).toBe(GOAL)
    api.mockImplementation(async () => started() as never)
    await click('重试同一请求')
    const [first, second] = posts()
    expect(second).toEqual(first)
    // The answer is for the first task, so the words typed since stay in the input.
    expect(onStarted).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()
  })
})

describe('the form on 任务', () => {
  it('starts one task itself, and leaves planning to the Agent only when asked', async () => {
    const { fillAgentDraft, onClose } = await form()
    expect(button('派活')?.getAttribute('aria-disabled')).toBe('true')
    await type('任务目标', GOAL)
    await type('验收要求', '测试通过')
    await click('让它先规划')
    expect(fillAgentDraft).toHaveBeenCalledExactlyOnceWith(owner, expect.stringContaining(GOAL))
    expect(posts()).toHaveLength(0)
    await click('派活')
    expect((posts()[0]![1] as { body: unknown }).body).toMatchObject({ requirements: GOAL, acceptance: '测试通过' })
    expect(onClose).toHaveBeenCalledOnce()
    expect(fillAgentDraft).toHaveBeenCalledOnce()
  })

  it('starts nothing on a card that no longer holds: it shows the current one and waits for another press', async () => {
    let basis = 'a'.repeat(64)
    api.mockImplementation(async (_path, init) => {
      if ((init as { method?: string } | undefined)?.method !== 'POST') return card(basis) as never
      if ((init as { body: { basis: string } }).body.basis === 'b'.repeat(64)) return started() as never
      basis = 'b'.repeat(64)
      throw refusal(409, 'dispatch-stale')
    })
    const { onClose } = await form()
    await type('任务目标', GOAL)
    await click('派活')
    expect(dialog()!.textContent).toContain('派活条件刚刚变了，没有开始')
    expect(posts()).toHaveLength(1)
    expect(onClose).not.toHaveBeenCalled()
    await click('派活')
    const ids = posts().map(call => (call[1] as { body: { requestId: string } }).body.requestId)
    expect(new Set(ids).size).toBe(2)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('keeps the form with the reason when the Host refuses, or the task could not start', async () => {
    const answer = vi.fn<() => Promise<Handoff>>()
    api.mockImplementation(async (_path, init) =>
      (init as { method?: string } | undefined)?.method === 'POST' ? (answer() as never) : (card() as never),
    )
    const { onClose } = await form()
    await type('任务目标', GOAL)
    answer.mockRejectedValueOnce(refusal(403, 'agent-dispatch-off'))
    await click('派活')
    expect(dialog()!.textContent).toContain('没有开启「允许派活」')
    answer.mockResolvedValueOnce(
      started({ status: 'start-failed', failure: { code: 'agent-start-failed', message: '启动失败' } as Handoff['failure'] }),
    )
    await click('派活')
    expect(dialog()!.textContent).toContain('任务没有开始 · 启动失败')
    expect(onClose).not.toHaveBeenCalled()
    expect(fields()[0]).toBe(GOAL)
  })

  it('has no project to preselect, a chat it cannot return to yet or an unreadable card: the press waits, with why', async () => {
    await form({ agent: { defaultProjectId: undefined } })
    await type('任务目标', GOAL)
    expect(api).not.toHaveBeenCalled()
    expect(button('派活')?.getAttribute('aria-disabled')).toBe('true')

    await act(async () => root.render(null))
    const carrying = { agentChats: { [owner]: { state: 'empty', carryContextFrom: 'before' } } } as Partial<AppSnapshot>
    const { fillAgentDraft } = await form({ chat: null, snapshot: carrying })
    await type('任务目标', GOAL)
    expect(dialog()!.textContent).toContain('先和它说一句话接上之前的对话')
    expect(button('派活')?.getAttribute('aria-disabled')).toBe('true')
    // The Agent can still be asked, which is also how its chat begins.
    await click('让它先规划')
    expect(fillAgentDraft).toHaveBeenCalledOnce()

    await act(async () => root.render(null))
    api.mockRejectedValueOnce(refusal(409, 'dispatch-unavailable'))
    await form()
    await type('任务目标', GOAL)
    expect(dialog()!.textContent).toContain('没有可以接活的 Harness')
    expect(button('派活')?.getAttribute('aria-disabled')).toBe('true')
    await click('重新读取')
    expect(button('派活')?.getAttribute('aria-disabled')).toBeNull()
  })

  it('starts the first task of an Agent nobody has talked with, and stays up while the Host makes its chat', async () => {
    let answer!: (made: Handoff) => void
    api.mockImplementation(async (_path, init) =>
      (init as { method?: string } | undefined)?.method === 'POST'
        ? (new Promise<Handoff>(resolve => (answer = resolve)) as never)
        : (card() as never),
    )
    const { onClose } = await form({ chat: null })
    expect(dialog()!.textContent).toContain('同时建立它的主对话')
    await type('任务目标', GOAL)
    await click('派活')
    const reads = api.mock.calls.length
    // The chat turns up in the snapshot before the answer does. Neither step may read as a reason to wait, or as another press.
    for (const chat of [{ state: 'starting' }, { state: 'ready', sessionId: 'chat' }]) {
      const { shell } = shellOf({ snapshot: { agentChats: { [owner]: chat } } as Partial<AppSnapshot> })
      await show(AgentDispatch as never, { shell, owner, blocked: false, onClose })
      expect(dialog()!.textContent).not.toContain('正在确认它的主对话')
      await click('正在派活…', dialog()!)
      expect(fields()[0]).toBe(GOAL)
    }
    expect(api).toHaveBeenCalledTimes(reads)
    expect(posts()).toHaveLength(1)
    await act(async () => answer(started()))
    expect(posts()).toHaveLength(1)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('sends a first press again as the same request, so its chat and its task are made once', async () => {
    api.mockImplementation(async (_path, init) => {
      if ((init as { method?: string } | undefined)?.method === 'POST') throw new ApiTimeoutError()
      return card() as never
    })
    const { onClose } = await form({ chat: null })
    await type('任务目标', GOAL)
    await click('派活')
    expect(dialog()!.textContent).toContain('结果未知')
    api.mockImplementation(async () => started() as never)
    await click('重试同一请求')
    expect(posts()).toHaveLength(2)
    expect(posts()[1]).toEqual(posts()[0])
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('opens on the project of the page that asked, unless the words name their own', async () => {
    const chosen = () => document.querySelector<HTMLSelectElement>('.agent-dispatch-dialog select')!.value
    await form({}, { initialProjectId: 'docs' })
    expect(chosen()).toBe('docs')
    // Still the whole form of 任务: planning first stays on offer.
    expect(button('让它先规划')).toBeDefined()
    await act(async () => root.render(null))
    await form({}, { initialProjectId: 'docs', task: { goal: GOAL, projectId: 'shop' } })
    expect(chosen()).toBe('shop')
    await act(async () => root.render(null))
    await form({}, { initialProjectId: 'gone' })
    expect(chosen()).toBe('shop')
  })

  it('leaves a team, and a Host that takes no press, to the Agent and its own confirmation', async () => {
    const preset: TeamPreset = {
      id: 'pre_1',
      name: '前后端',
      revision: 1,
      roles: [{ id: 'a', name: '前端' }],
    } as TeamPreset
    const team = await form({ snapshot: { teamPresets: [preset] } as Partial<AppSnapshot> }, { initial: preset })
    await type('任务目标', GOAL)
    expect(button('派活')).toBeUndefined()
    await click('去对话确认')
    expect(team.fillAgentDraft).toHaveBeenCalledExactlyOnceWith(owner, expect.stringContaining('前后端'))

    await act(async () => root.render(null))
    const old = await form({ catalog: { features: { singleAgentChat: true } } as Partial<HostCatalog> })
    await type('任务目标', GOAL)
    expect(button('派活')).toBeUndefined()
    await click('去对话确认')
    expect(old.fillAgentDraft).toHaveBeenCalledOnce()
    expect(api).not.toHaveBeenCalled()
  })
})

describe('任务 beside a chat that cannot take a message', () => {
  const done = (): AgentCodeSession => ({
    task: { id: 'code-1', title: '修好登录', status: 'idle', harnessId: 'gone', updatedAt: at },
    handoff: {
      id: 'hf_1',
      sourceSessionId: 'chat',
      targetSessionId: 'code-1',
      status: 'returned',
      returnScope: 'summary',
      updatedAt: at,
    },
    group: 'settled',
    dispatches: 1,
  })
  const page = async (setup: Setup = {}, extra: Partial<ShellState> = {}) => {
    const made = shellOf(setup)
    const shell = Object.assign(made.shell, {
      agentSessionView: () => undefined,
      agentMentions: {},
      delegation: { isBusy: () => false },
      submission: { isTargetBusy: () => false },
      stopping: new Set<string>(),
      ...extra,
    })
    const Page = () =>
      createElement(
        'div',
        null,
        createElement(TasksPageEntry, { shell, owner, onDispatch: () => {} }),
        createElement(AgentSessions, { shell, owner, work: { code: [done()], teams: [], leads: new Map() }, frozen: false }),
      )
    await show(Page, {})
    return made
  }

  it('starts a task by a press while the chat replies or holds something, and lets 追问 wait for the chat it writes in', async () => {
    const free = await page()
    expect([blocked('派活'), blocked('追问')]).toEqual([false, false])
    await click('追问')
    expect(free.fillAgentDraft).toHaveBeenCalledExactlyOnceWith(owner, expect.stringContaining('code-1'))

    const waits: Array<[Setup, Partial<ShellState>]> = [
      [{ chat: { status: 'running' } }, {}],
      [{ chat: { pendingQuestions: 1 } }, {}],
      [{}, { submission: { isTargetBusy: () => true } as unknown as ShellState['submission'] }],
      [{}, { agentMentions: { targetId: 'agt_other' } as unknown as ShellState['agentMentions'] }],
    ]
    for (const [setup, extra] of waits) {
      const made = await page(setup, extra)
      expect([blocked('派活'), blocked('追问')], JSON.stringify([setup, Object.keys(extra)])).toEqual([false, true])
      await click('追问')
      expect(made.fillAgentDraft).not.toHaveBeenCalled()
    }
    await page({ connection: 'offline' })
    expect([blocked('派活'), blocked('追问')]).toEqual([true, true])
  })

  it('holds both back alike where 派活 is a draft too', async () => {
    const older = { catalog: { features: { singleAgentChat: true } } as Partial<HostCatalog> }
    await page(older)
    expect([blocked('派活'), blocked('追问')]).toEqual([false, false])
    await page({ ...older, chat: { status: 'running' } })
    expect([blocked('派活'), blocked('追问')]).toEqual([true, true])
  })
})

describe('a task the person started, in the chat', () => {
  it('is a record line with its state, whose words are shown as they are', () => {
    const line = (extra: Partial<Handoff> = {}) =>
      renderToStaticMarkup(createElement(DirectDispatchLine, { handoff: started(extra), onOpen: () => {} }))
    const html = line({ requirements: `\n<b>${GOAL}</b>\n第二行` })
    expect(html).toContain('你派了一个任务')
    expect(html).toContain(`&lt;b&gt;${GOAL}&lt;/b&gt;`)
    expect(html).not.toContain('第二行')
    expect(html).toContain('role="note"')
    expect(renderToStaticMarkup(createElement(DirectDispatchLine, { handoff: started() }))).not.toContain('<button')
  })

  it('never sends the task again through the plain handoff, which would drop its settings', () => {
    const kept = started({ status: 'start-unknown', materials: [], decisions: [], target: { kind: 'session', sessionId: 'code-1' } })
    expect(retryBody(kept)).toBeUndefined()
    const { direct: _direct, ...plain } = kept
    expect(retryBody(plain)).toMatchObject({ requestId: 'request-1', requirements: GOAL })
  })
})
