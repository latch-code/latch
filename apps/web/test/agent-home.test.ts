// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, AutomationSummary, CustomAgentSummary, HandoffSummary, TaskSummary } from '@latch-code/protocol'
import { AgentWorkbench } from '../src/agents/AgentWorkbench.tsx'
import { moreAttention } from '../src/agents/workbench.ts'
import { pageApi } from '../src/core/api.ts'
import { needsYouOf } from '../src/needsYouList.ts'
import { agentPageTab, agentPageTarget } from '../src/shell/routes.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 14, 10, 0) - minutes * 60_000).toISOString()
const agent = (extra: Partial<CustomAgentSummary> = {}): CustomAgentSummary =>
  ({
    id: 'agt_1',
    name: '小满',
    description: '看着发布',
    harnessId: 'standard',
    mode: 'agent',
    skillCount: 0,
    revision: 1,
    memoryCount: 0,
    sessionCount: 1,
    available: true,
    canAutomate: true,
    canDispatchCode: true,
    avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' },
    ...extra,
  }) as CustomAgentSummary
const task = (id: string, extra: Partial<TaskSummary> = {}): TaskSummary =>
  ({ id, title: id, status: 'idle', updatedAt: at(5), harnessId: 'standard', ...extra }) as TaskSummary
const chat = task('chat', { title: '晨会', agent: { customAgentId: 'agt_1' } } as Partial<TaskSummary>)
const sent = (id: string, target: string, status: HandoffSummary['status']): HandoffSummary =>
  ({
    id,
    sourceSessionId: 'chat',
    targetSessionId: target,
    status,
    returnScope: 'summary',
    autoReturn: true,
    agentDispatched: true,
    updatedAt: at(3),
  }) as HandoffSummary
const schedule = (id: string, state?: NonNullable<AutomationSummary['lastRun']>['state']): AutomationSummary =>
  ({
    id,
    name: id,
    customAgentId: 'agt_1',
    schedule: { kind: 'weekdays', time: '09:00' },
    enabled: true,
    state: 'ready',
    notify: true,
    revision: 1,
    ...(state ? { lastRun: { state, at: at(60) } } : {}),
  }) as AutomationSummary

type Parts = {
  tasks?: TaskSummary[]
  handoffs?: HandoffSummary[]
  automations?: AutomationSummary[]
  agent?: CustomAgentSummary
  snapshot?: Record<string, unknown>
}
const shellOf = ({ tasks = [], handoffs = [], automations = [], agent: one = agent(), snapshot = {} }: Parts, extra: object = {}) => {
  const catalog = {
    features: { singleAgentChat: true, automations: true, agentMentions: true, teamPresets: true },
    harnesses: [
      { id: 'standard', status: 'ready', modes: ['agent'], skills: true, capabilities: { display: { label: 'Latch', mark: 'latch' } } },
    ],
    providers: [],
    workspaces: [],
    defaults: {},
  }
  const state = {
    instanceId: 'i1',
    hostName: 'Mac',
    host: { hostId: 'h1' },
    tasks: [chat, ...tasks],
    handoffs,
    approvals: [],
    automations,
    customAgents: [one],
    agentChats: { agt_1: { state: 'ready', sessionId: 'chat' } },
    tasksComplete: true,
    catalog,
    device: { id: 'd1', dataScope: 'all', scopes: ['view', 'run'] },
    ...snapshot,
  }
  return {
    snapshot: state,
    needsYouHere: needsYouOf([], state as unknown as AppSnapshot),
    catalog,
    api: pageApi,
    connection: 'connected',
    phone: false,
    route: { entry: 'agents', myAgent: { id: 'agt_1', tab: 'home' } },
    current: null,
    selectedId: null,
    stopping: new Set<string>(),
    statuses: new Map(),
    now: Date.UTC(2026, 10, 14, 10, 0),
    access: { scopes: new Set(['view', 'run']), admin: false },
    preferences: {},
    profileShown: null,
    profileRetained: null,
    submission: { pending: null, sending: false, isTargetBusy: () => false },
    delegation: { sending: false, pending: null, pendingFor: () => null, sendingFor: () => false, isBusy: () => false },
    agentMentions: { rows: [], source: undefined },
    agentBatches: { rows: [] },
    firstChatDrafts: { peek: () => '' },
    hasSessionDraft: () => false,
    agentSessionView: () => undefined,
    lifecycle: {},
    audit: {},
    refresh: async () => {},
    openMyAgent: vi.fn(),
    openProfile: vi.fn(),
    choose: vi.fn(),
    ...extra,
  } as unknown as ShellState
}

let root: Root | undefined
let host: HTMLElement
beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  api.mockReset()
  api.mockImplementation(async () => ({ proposals: [], requests: [], exchanges: [] }))
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  host.remove()
})
const show = async (shell: ShellState) => {
  root ??= createRoot(host)
  await act(async () => root!.render(createElement(AgentWorkbench, { shell, owner: 'agt_1', onBack: () => {} })))
}
const groups = () => [...host.querySelectorAll<HTMLElement>('[data-group]')].map(item => item.dataset.group)
const group = (id: string) => host.querySelector<HTMLElement>(`[data-group="${id}"]`)
const more = () => group('more')!.querySelector<HTMLButtonElement>('.ui-fold-header')!
const tabs = () => [...host.querySelectorAll<HTMLElement>('.agent-view-switch [role="radio"]')]
/** 任务's own switch between the dispatched tasks and the teams and consultations. */
const halves = () => [...host.querySelectorAll<HTMLElement>('.agent-wb-task-head [aria-pressed]')]
const tasksPage = (work: 'code' | 'collaboration') =>
  shellOf(
    { tasks: [task('build', { status: 'running' })], handoffs: [sent('d1', 'build', 'started')] },
    { route: { entry: 'agents', myAgent: { id: 'agt_1', tab: 'home', work } } },
  )
const pressed = async (element: HTMLElement) => act(async () => element.click())

describe('an Agent’s three pages', () => {
  it('reads both halves of the former tabs as 任务, and everything else as before', () => {
    expect(agentPageTab({ tab: 'home' })).toBe('home')
    expect(agentPageTab({ tab: 'home', work: 'code' })).toBe('tasks')
    expect(agentPageTab({ tab: 'home', work: 'collaboration' })).toBe('tasks')
    for (const tab of ['delegate', 'schedules', undefined] as const) expect(agentPageTab(tab ? { tab } : {})).toBe('chat')
    expect(agentPageTab(undefined)).toBe('chat')
    for (const page of ['chat', 'home', 'tasks'] as const) expect(agentPageTab(agentPageTarget('a', page))).toBe(page)
    // 任务 opens on the dispatched tasks.
    expect(agentPageTarget('a', 'tasks')).toEqual({ id: 'a', tab: 'home', work: 'code' })
  })

  it('has 对话, 主页 and 任务 in the header, 任务 chosen on either half', async () => {
    await show(shellOf({}))
    expect(tabs().map(tab => tab.textContent)).toEqual(['对话', '主页', '任务'])
    expect(tabs().map(tab => tab.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false'])
    for (const work of ['code', 'collaboration'] as const) {
      await show(tasksPage(work))
      expect(tabs().map(tab => tab.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true'])
    }
  })

  it('opens the half an old link names, and moves between them without leaving 任务', async () => {
    const tasks = tasksPage('code')
    await show(tasks)
    expect(halves().map(half => [half.textContent, half.getAttribute('aria-pressed')])).toEqual([
      ['派出的任务', 'true'],
      ['分工与咨询', 'false'],
    ])
    expect(host.querySelector('[data-agent-session="build"]')).not.toBeNull()
    expect(host.querySelector('.agent-wb-task-head')?.textContent).toContain('派活')
    // Nothing of 主页 is drawn on 任务.
    expect(groups()).toEqual([])
    await pressed(halves()[1]!)
    expect(tasks.openMyAgent).toHaveBeenCalledExactlyOnceWith({ id: 'agt_1', tab: 'home', work: 'collaboration' })
    await show(tasksPage('collaboration'))
    expect(halves().map(half => half.getAttribute('aria-pressed'))).toEqual(['false', 'true'])
    expect(host.querySelector('[data-agent-session="build"]')).toBeNull()
  })

  it('shows 主页 for a link to the tasks of an Agent that works on another computer', async () => {
    await show(
      shellOf(
        { agent: agent({ workComputer: { hostId: 'h2', name: 'Mini' } as never }) },
        { route: { entry: 'agents', myAgent: { id: 'agt_1', tab: 'home', work: 'code' } } },
      ),
    )
    expect(groups()).toContain('more')
    expect(host.querySelector('.agent-wb-task-head')).toBeNull()
    expect(host.querySelector('.agent-view-switch')?.textContent).not.toContain('任务')
  })
})

describe('主页 as an inbox', () => {
  it('lists what needs a person, what is under way and what finished, in that order, then 更多', async () => {
    await show(
      shellOf({
        tasks: [
          task('unsure'),
          task('build', { title: '升级依赖', status: 'running' }),
          task('waits', { title: '写完了还没交回', status: 'completed' as never }),
          task('done', { title: '修好登录' }),
        ],
        handoffs: [
          sent('d1', 'unsure', 'start-unknown'),
          sent('d2', 'build', 'started'),
          sent('d3', 'waits', 'started'),
          sent('d4', 'done', 'returned'),
        ],
      }),
    )
    expect(groups()).toEqual(['attention', 'running', 'completed', 'more'])
    const rows = (id: string) =>
      [...group(id)!.querySelectorAll<HTMLElement>('[data-delegated-handoff]')].map(row => row.dataset.delegatedHandoff)
    expect(rows('attention')).toEqual(['d1'])
    // A finished task stays under way until its result is back with the Agent, and every row says its state in a word.
    expect(rows('running')).toEqual(['d2', 'd3'])
    expect([...group('running')!.querySelectorAll('.ui-status-word')].map(word => word.textContent)).toEqual(['运行中', '待交回'])
    expect(rows('completed')).toEqual(['d4'])
    expect(group('attention')!.querySelector('h3')?.textContent).toBe('需要你')
    expect(group('running')!.querySelector('h3')?.textContent).toBe('进行中')
    expect(group('completed')!.querySelector('h3')?.textContent).toBe('最近完成')
  })

  it('lists a follow result and a paused schedule, counting only the paused schedule', async () => {
    const paused = { ...schedule('晨报', 'completed'), state: 'paused' } as AutomationSummary
    const shell = shellOf(
      {
        tasks: [task('watched', { title: '盯着的会话' })],
        automations: [paused],
        snapshot: {
          sessionFollows: [
            {
              id: 'f',
              agentId: 'agt_1',
              projectId: 'web',
              sessionIds: ['watched'],
              events: 'both',
              duration: 'manual',
              createdAt: at(90),
              notices: [{ id: 'n', sessionId: 'watched', kind: 'result', at: at(5), runId: 'run' }],
            },
          ],
        },
      },
      { openEvidence: vi.fn(), visitInbox: vi.fn() },
    )
    const needsYouHere = needsYouOf(
      [
        {
          eventId: 'aps:1',
          category: 'problem',
          kind: 'schedule-paused',
          at: at(10),
          active: true,
          unread: true,
          automationId: paused.id,
          sessionTitle: '晨报',
        },
      ],
      shell.snapshot,
    )
    await show({ ...shell, needsYouHere } as ShellState)
    expect(groups()[0]).toBe('attention')
    const rows = [...group('attention')!.querySelectorAll<HTMLElement>('.work-overview-list > li')]
    expect(rows.map(row => row.querySelector('.work-overview-row-title')?.textContent)).toEqual(['晨报', '盯着的会话'])
    expect(needsYouHere).toHaveLength(2)
    expect(group('attention')!.querySelector('h3 + *')?.textContent).toBe('1')
    await pressed(rows[1]!.querySelector('button')!)
    expect(shell.openEvidence).toHaveBeenCalledExactlyOnceWith({ agentId: 'agt_1', sessionId: 'watched', noticeId: 'n' })
    await pressed(rows[0]!.querySelector('button')!)
    expect(shell.visitInbox).toHaveBeenCalledExactlyOnceWith(needsYouHere[0]!.key)
  })

  it('is one calm line instead of three empty lists', async () => {
    await show(shellOf({}))
    expect(groups()).toEqual(['calm', 'more'])
    expect(group('calm')!.textContent).toBe('现在没有需要你的事。')
  })

  it('says it cannot tell yet while the proposals the snapshot counts are still being read, or could not be', async () => {
    let settle: (reason: Error) => void = () => {}
    api.mockImplementation(path =>
      String(path).includes('proposals')
        ? new Promise((_, reject) => {
            settle = reject
          })
        : Promise.resolve({ requests: [] } as never),
    )
    await show(shellOf({ snapshot: { agentProposals: { agt_1: { pending: 2 } } } }))
    expect(groups()).toEqual(['more'])
    expect(host.textContent).toContain('正在读取需要你的事')
    await act(async () => settle(new Error('offline')))
    expect(groups()).toEqual(['more'])
    expect(host.textContent).toContain('有需要你的事，但没能读取')
    expect(host.textContent).not.toContain('现在没有需要你的事')
  })
})

describe('更多 under the three lists', () => {
  it('starts shut, says what is in it, and holds the schedules and the presets, not the settings again', async () => {
    await show(shellOf({ automations: [schedule('晨报', 'completed')] }))
    expect(more().getAttribute('aria-expanded')).toBe('false')
    expect(more().textContent).toContain('更多')
    expect(more().textContent).toContain('1 个定时任务')
    await pressed(more())
    expect(more().getAttribute('aria-expanded')).toBe('true')
    const cards = [...group('more')!.querySelectorAll('.agent-wb-card h3')].map(title => title.textContent)
    expect(cards).toEqual(['定时任务', '团队编制'])
    for (const word of ['工作位置', '已开启的能力', '设置']) expect(group('more')!.textContent).not.toContain(word)
    // The result itself is a recent one, listed above.
    expect(group('completed')!.textContent).toContain('晨报')
  })

  it('opens by itself for a missed schedule, stays shut once a person shuts it, and opens again for the next one', async () => {
    const missed = shellOf({ automations: [schedule('晨报', 'missed')] })
    await show(missed)
    expect(more().getAttribute('aria-expanded')).toBe('true')
    // A time that passed without a run has no result, so it is not among the finished ones.
    expect(groups()).toEqual(['calm', 'more'])
    expect(group('more')!.querySelector('.agent-upcoming-row .ui-status-word')?.textContent).toBe('错过')
    await pressed(more())
    await show(shellOf({ automations: [schedule('晨报', 'missed')] }))
    expect(more().getAttribute('aria-expanded')).toBe('false')
    expect(more().textContent).toContain('错过 1 次')
    await show(shellOf({ automations: [schedule('晨报', 'completed')] }))
    expect(more().getAttribute('aria-expanded')).toBe('false')
    await show(missed)
    expect(more().getAttribute('aria-expanded')).toBe('true')
  })

  it('says a limit that always stands on its own line, without opening for it', async () => {
    const limited = (state?: 'missed' | 'completed') =>
      shellOf({ agent: agent({ canAutomate: false }), automations: state ? [schedule('晨报', state)] : [] })
    await show(limited())
    expect(more().getAttribute('aria-expanded')).toBe('false')
    expect(more().querySelector('.agent-fold-warn[data-lock]')?.textContent).toBe('后台仅限内置')
    // Open, it stands inside, once.
    await pressed(more())
    expect(more().textContent).not.toContain('后台仅限内置')
    expect(group('more')!.querySelector('[data-warn][data-lock]')?.textContent).toBe('后台仅限内置')
    await pressed(more())
    await show(limited('missed'))
    expect(more().getAttribute('aria-expanded')).toBe('true')
    await pressed(more())
    expect(more().querySelector('.agent-fold-warn')?.textContent).toBe('错过 1 次 · 后台仅限内置')
    // One that cannot run at all says that instead.
    await show(shellOf({ agent: agent({ canAutomate: false, available: false }) }))
    expect(more().textContent).not.toContain('后台仅限内置')
  })

  it('counts the schedules that missed their time and the outside replies nobody can vouch for', () => {
    expect(moreAttention({ missedSchedules: [] }, undefined)).toEqual({ missed: 0, unverified: 0 })
    expect(moreAttention({ missedSchedules: [schedule('a', 'missed')] }, [{ unknownCount: 0 }, { unknownCount: 2 }])).toEqual({
      missed: 1,
      unverified: 2,
    })
  })
})
