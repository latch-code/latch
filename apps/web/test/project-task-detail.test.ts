// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BUILTIN_HARNESS_LABEL,
  type AppSnapshot,
  type HostCatalog,
  type TaskDetail,
  type TaskSummary,
  type WorkItemSummary,
} from '@latch-code/protocol'
import { HostScope } from '../src/core/hostScope.tsx'
import { LEVEL_COPY } from '../src/agents/dispatchLevels.ts'
import { DispatcherName } from '../src/shell/DispatcherName.tsx'
import { projectStages } from '../src/shell/projectTaskFilter.ts'
import { cardsInProject } from '../src/shell/projectCards.ts'
import { isCurrentTaskDetail, ProjectTasks } from '../src/shell/ProjectTasks.tsx'
import { ProjectSettings } from '../src/shell/ProjectSettings.tsx'
import type { ProjectController } from '../src/shell/useProjectController.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import { snapshot } from './collaboration-snapshot.ts'
import { fakeHostApi } from './host-api.ts'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const time = '2026-12-28T12:00:00.000Z'

function projectExtras(cards: ReturnType<typeof cardsInProject>) {
  return {
    ledger: {
      value: undefined,
      kept: undefined,
      error: undefined,
      visible: false,
      online: true,
      summary: undefined,
      milestone: 0,
      canWrite: false,
      reload: vi.fn(),
    },
    stages: projectStages(cards.groups, [], Date.parse(time)),
    openProposal: vi.fn(),
  }
}

const catalog: HostCatalog = {
  harnesses: [
    {
      id: 'standard',
      name: 'Latch',
      status: 'ready',
      builtin: true,
      modes: ['agent', 'chat'],
      capabilities: { display: { label: BUILTIN_HARNESS_LABEL, mark: 'latch' } },
    } as unknown as HostCatalog['harnesses'][number],
  ],
  providers: [],
  defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'web' },
  workspaces: [{ id: 'web', name: '星图工作台', path: '/tmp/web' }],
  features: {
    sessionFollows: true,
    workItemReview: true,
    changes: true,
    gitDelivery: true,
  },
}

const makeTask = (id: string, extra: Partial<TaskSummary> = {}): TaskSummary =>
  ({
    id,
    workspaceId: 'web',
    title: '重构支付回调幂等校验与重试队列',
    mode: 'agent',
    status: 'running',
    runId: 'run-1',
    branch: 'feat/payment-retry',
    updatedAt: time,
    harnessId: 'standard',
    board: { card: true, group: 'running' },
    ...extra,
  }) as TaskSummary

const makeItem = (id: string, sessionIds: string[], extra: Partial<WorkItemSummary> = {}): WorkItemSummary =>
  ({
    id,
    title: '补齐跨端恢复断言',
    projectId: 'web',
    sessionIds,
    board: { group: 'deliver', reason: 'settled' },
    revision: 1,
    createdAt: time,
    updatedAt: time,
    ...extra,
  }) as WorkItemSummary

function mount(element: ReturnType<typeof createElement>) {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  act(() => {
    root.render(element)
  })
  return {
    container,
    unmount() {
      act(() => {
        root.unmount()
      })
      container.remove()
    },
  }
}

function stubImmediateIntersection() {
  const original = globalThis.IntersectionObserver
  class ImmediateObserver {
    readonly #cb: IntersectionObserverCallback
    constructor(cb: IntersectionObserverCallback) {
      this.#cb = cb
    }
    observe(target: Element) {
      this.#cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
    }
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
  vi.stubGlobal('IntersectionObserver', ImmediateObserver)
  return () => vi.stubGlobal('IntersectionObserver', original)
}

function makeShell(state: AppSnapshot, api = fakeHostApi(), extra: Partial<ShellState> = {}): ShellState {
  return {
    api,
    snapshot: state,
    catalog: state.catalog,
    connection: 'connected',
    onStage: true,
    layer: false,
    board: false,
    phone: false,
    canStart: true,
    route: { entry: 'sessions', projectId: 'web' },
    access: { local: true, admin: true, legacy: false, scopes: new Set(['view', 'run']) },
    cancelUncertain: new Set(),
    stopping: new Set(),
    proposalWrites: { states: new Map(), accept: vi.fn(), dismiss: vi.fn(), retry: vi.fn(), forget: vi.fn() },
    openEvidence: vi.fn(),
    openAgentRoom: vi.fn(),
    openItem: vi.fn(),
    setToast: vi.fn(),
    refresh: vi.fn(),
    ...extra,
  } as unknown as ShellState
}

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).latchShell
  vi.restoreAllMocks()
})

describe('ProjectTasks detail polish and stability', () => {
  it('keeps running session detail valid across SSE updatedAt advances while guarding runId and settled updates', () => {
    const running = makeTask('ses-1', { status: 'running', runId: 'run-1', updatedAt: '2026-12-28T12:00:05.000Z' })
    const detail = {
      summary: makeTask('ses-1', { status: 'running', runId: 'run-1', updatedAt: '2026-12-28T12:00:04.000Z' }),
      messages: [],
      approvals: [],
    } as unknown as TaskDetail

    // SSE ticks summary.updatedAt between 1.8s polls; same runId must stay current without flickering.
    expect(isCurrentTaskDetail(running, detail)).toBe(true)
    // Different runId or task id is always rejected.
    expect(isCurrentTaskDetail({ ...running, runId: 'run-2' }, detail)).toBe(false)
    expect(isCurrentTaskDetail({ ...running, id: 'ses-2' }, detail)).toBe(false)
    // Running without runId falls back to exact updatedAt equality.
    const noRunTask = makeTask('ses-1', { status: 'running', runId: undefined, updatedAt: time })
    const noRunDetail = { ...detail, summary: makeTask('ses-1', { status: 'running', runId: undefined, updatedAt: time }) }
    expect(isCurrentTaskDetail(noRunTask, noRunDetail)).toBe(true)
    expect(isCurrentTaskDetail({ ...noRunTask, updatedAt: '2026-12-28T12:00:01.000Z' }, noRunDetail)).toBe(false)
    // Settled sessions require exact updatedAt match.
    const settled = makeTask('ses-1', { status: 'idle', runId: 'run-1', updatedAt: '2026-12-28T12:00:05.000Z' })
    expect(isCurrentTaskDetail(settled, detail)).toBe(false)
    expect(isCurrentTaskDetail({ ...settled, updatedAt: '2026-12-28T12:00:04.000Z' }, detail)).toBe(true)
  })

  it('renders live running tool status inside the excerpt card and aligns cloud handoff with evidence review on one sm action row', async () => {
    const restoreIo = stubImmediateIntersection()
    ;(window as unknown as Record<string, unknown>).latchShell = {
      kind: 'electron',
      platform: 'darwin',
      computers: {
        list: async () => ({ computers: [] }),
        subscribe: () => () => {},
        inspectCloudHandoff: async () => ({ computers: [] }),
        cloudHandoff: async () => ({ ok: true }),
      },
    }
    const running = makeTask('ses-run', {
      live: { runId: 'run-1', since: time, lastEventAt: time, activity: 'command', runStartedAt: '2026-12-28T11:59:40.000Z' },
    })
    const api = fakeHostApi()
    api.mockImplementation(async (path: string) => {
      if (path.startsWith('tasks/ses-run')) {
        return {
          summary: { ...running, updatedAt: '2026-12-28T11:59:59.000Z' },
          approvals: [],
          messages: [
            { id: 'u1', role: 'user', text: '跑一下单测' },
            {
              id: 't1',
              role: 'tool',
              state: 'running',
              toolName: 'bash',
              tool: { kind: 'execute', toolTitle: 'pnpm test', input: 'pnpm test' },
            },
          ],
        }
      }
      return { entries: [] }
    })
    const state = snapshot([running], { catalog })
    const cards = cardsInProject(state, 'web', Date.parse(time))
    const shell = makeShell(state, api, {
      desktopComputers: {
        computers: [
          { hostId: 'local', name: '这台 Mac', local: true, state: 'online' },
          { hostId: 'cloud', name: 'Linux 主机', local: false, state: 'online' },
        ] as unknown as NonNullable<ShellState['desktopComputers']>['computers'],
      },
    })

    const view = mount(
      createElement(HostScope, {
        api,
        children: createElement(ProjectTasks, {
          ...projectExtras(cards),
          shell,
          cards,
          filter: {},
          setFilter: vi.fn(),
          lastVisit: undefined,
          changes: false,
          focus: { id: running.id },
          select: vi.fn(),
          review: vi.fn(),
          compose: vi.fn(),
        }),
      }),
    )
    try {
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      const detail = view.container.querySelector('.pj-detail')!
      expect(detail.querySelector('.pj-detail-head h3')?.textContent).toBe('重构支付回调幂等校验与重试队列')
      expect(detail.querySelector('.pj-detail-meta')?.textContent).toContain('feat/payment-retry')

      const excerpt = detail.querySelector('.pj-excerpt')!
      expect(excerpt.querySelector('.ui-status-word[data-tone="running"]')).not.toBeNull()
      expect(excerpt.querySelector('.pj-excerpt-step')?.textContent).toContain('pnpm test')
      // Action buttons must live outside .pj-excerpt in a single unified .pj-actions row, both at size="sm".
      expect(excerpt.querySelector('.pj-actions')).toBeNull()
      const actionRows = detail.querySelectorAll('.pj-list > .pj-actions')
      expect(actionRows).toHaveLength(1)
      const buttons = Array.from(actionRows[0]!.querySelectorAll<HTMLButtonElement>('button.ui-button'))
      expect(buttons.map(b => b.textContent?.trim())).toEqual(['交给其他电脑继续', '查看依据与跟进'])
      expect(buttons.map(b => b.getAttribute('data-size'))).toEqual(['sm', 'sm'])
      expect(buttons[0]!.getAttribute('aria-disabled')).toBeNull()
    } finally {
      view.unmount()
      restoreIo()
    }
  })

  it.each(['offline', 'connected'] as const)('does not announce an empty reply before the first detail read (%s)', async connection => {
    const restoreIo = stubImmediateIntersection()
    const task = makeTask('ses-first-read', { status: 'idle', runOutcome: 'completed', board: { card: true, group: 'deliver' } })
    const state = snapshot([task], { catalog })
    const api = fakeHostApi()
    let answer!: () => void
    const waiting = new Promise<void>(resolve => {
      answer = resolve
    })
    api.mockImplementation(async (path: string) => {
      if (!path.startsWith('tasks/ses-first-read')) return { entries: [] }
      await waiting
      return {
        summary: task,
        approvals: [],
        messages: [
          { id: 'u', role: 'user', text: '检查' },
          { id: 'a', role: 'assistant', text: '已通过' },
        ],
      }
    })
    const cards = cardsInProject(state, 'web', Date.parse(time))
    const view = mount(
      createElement(HostScope, {
        api,
        children: createElement(ProjectTasks, {
          ...projectExtras(cards),
          shell: makeShell(state, api, { connection }),
          cards,
          filter: {},
          setFilter: vi.fn(),
          lastVisit: undefined,
          changes: false,
          focus: { id: task.id },
          select: vi.fn(),
          review: vi.fn(),
          compose: vi.fn(),
        }),
      }),
    )
    try {
      const excerpt = view.container.querySelector('.pj-excerpt')!
      expect(excerpt.textContent).not.toContain('还没有回复')
      if (connection === 'offline') expect(excerpt.textContent).toContain('连接恢复')
      else {
        await act(async () => {
          answer()
          await waiting
        })
        expect(excerpt.textContent).toContain('已通过')
      }
    } finally {
      answer()
      view.unmount()
      restoreIo()
    }
  })

  it('places secondary item actions before primary acceptance in one row and separates room provenance', async () => {
    const restoreIo = stubImmediateIntersection()
    const doneTask = makeTask('ses-done', {
      status: 'idle',
      runOutcome: 'completed',
      board: { group: 'deliver' },
    })
    const workItem = makeItem('itm-1', [doneTask.id], {
      roomSource: { roomId: 'room-1', messageId: 'msg-1' },
    })
    const api = fakeHostApi()
    api.mockImplementation(async (path: string) => {
      if (path.startsWith('tasks/ses-done')) {
        return {
          summary: doneTask,
          approvals: [],
          messages: [
            { id: 'u1', role: 'user', text: '修复问题' },
            { id: 'a1', role: 'assistant', text: '已修复并验证通过。' },
          ],
        }
      }
      return { entries: [] }
    })
    const state = snapshot([doneTask], {
      catalog,
      items: [workItem],
      agentRooms: [
        {
          id: 'room-1',
          title: '架构讨论',
          memberIds: ['a1'],
          autoRelay: false,
          relayLimit: 2,
          consecutiveBotTurns: 0,
          messageCount: 1,
          revision: 1,
          createdAt: time,
          updatedAt: time,
        },
      ],
    })
    const cards = cardsInProject(state, 'web', Date.parse(time))
    const shell = makeShell(state, api)
    const view = mount(
      createElement(HostScope, {
        api,
        children: createElement(ProjectTasks, {
          ...projectExtras(cards),
          shell,
          cards,
          filter: {},
          setFilter: vi.fn(),
          lastVisit: undefined,
          changes: false,
          focus: { id: doneTask.id },
          select: vi.fn(),
          review: vi.fn(),
          compose: vi.fn(),
        }),
      }),
    )
    try {
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      const itemSection = view.container.querySelector('.pj-item-section')!
      const rows = Array.from(itemSection.querySelectorAll('.pj-actions'))
      expect(rows).toHaveLength(2)
      expect(Array.from(rows[0]!.querySelectorAll('button')).map(b => b.textContent?.trim())).toEqual(['查看原发言'])
      expect(Array.from(rows[1]!.querySelectorAll('button')).map(b => b.textContent?.trim())).toEqual(['查看待办与讨论', '查看验收'])
    } finally {
      view.unmount()
      restoreIo()
    }
  })

  it('does not arm a 1-second interval timer when a running session has no runStartedAt clock', async () => {
    const restoreIo = stubImmediateIntersection()
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const runningWithoutClock = makeTask('ses-no-clock', {
      live: { runId: 'run-1', since: time, lastEventAt: time, activity: 'model' },
    })
    const api = fakeHostApi()
    api.mockImplementation(async () => ({ summary: runningWithoutClock, approvals: [], messages: [] }))
    const state = snapshot([runningWithoutClock], { catalog })
    const cards = cardsInProject(state, 'web', Date.parse(time))
    const shell = makeShell(state, api)

    const view = mount(
      createElement(HostScope, {
        api,
        children: createElement(ProjectTasks, {
          ...projectExtras(cards),
          shell,
          cards,
          filter: {},
          setFilter: vi.fn(),
          lastVisit: undefined,
          changes: false,
          focus: { id: runningWithoutClock.id },
          select: vi.fn(),
          review: vi.fn(),
          compose: vi.fn(),
        }),
      }),
    )
    try {
      await act(async () => {
        await Promise.resolve()
      })
      const oneSecondIntervals = setIntervalSpy.mock.calls.filter(([, delay]) => delay === 1000)
      expect(oneSecondIntervals).toHaveLength(0)
    } finally {
      view.unmount()
      restoreIo()
    }
  })

  it('memoizes live tool step parsing so 1-second elapsed clock ticks never re-traverse detail.messages', async () => {
    vi.useFakeTimers({ now: Date.parse(time) })
    const restoreIo = stubImmediateIntersection()
    const runningWithClock = makeTask('ses-clock', {
      live: { runId: 'run-1', since: time, lastEventAt: time, activity: 'command', runStartedAt: '2026-12-28T11:59:50.000Z' },
    })
    let messageTraversals = 0
    const rawMessages = [
      { id: 'u1', role: 'user' as const, text: '执行检查' },
      {
        id: 't1',
        role: 'tool' as const,
        state: 'running' as const,
        toolName: 'bash',
        tool: { kind: 'execute' as const, toolTitle: 'pnpm check:quick', input: 'pnpm check:quick' },
      },
    ]
    const trackedMessages = new Proxy(rawMessages, {
      get(target, prop, receiver) {
        if (prop === 'findLast' || prop === Symbol.iterator) messageTraversals++
        return Reflect.get(target, prop, receiver)
      },
    })
    const api = fakeHostApi()
    api.mockImplementation(async () => ({
      summary: runningWithClock,
      approvals: [],
      messages: trackedMessages,
    }))
    const state = snapshot([runningWithClock], { catalog })
    const cards = cardsInProject(state, 'web', Date.parse(time))
    const shell = makeShell(state, api)

    const view = mount(
      createElement(HostScope, {
        api,
        children: createElement(ProjectTasks, {
          ...projectExtras(cards),
          shell,
          cards,
          filter: {},
          setFilter: vi.fn(),
          lastVisit: undefined,
          changes: false,
          focus: { id: runningWithClock.id },
          select: vi.fn(),
          review: vi.fn(),
          compose: vi.fn(),
        }),
      }),
    )
    try {
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      const statusEl = () => view.container.querySelector('.pj-excerpt .ui-status-word')
      expect(statusEl()?.textContent).toContain('0:10')
      const traversalsAfterMount = messageTraversals
      expect(traversalsAfterMount).toBeGreaterThan(0)

      // Advance 1-second clock tick (before 1.8s poll fires): elapsed clock updates to 0:11 with ZERO message re-traversals.
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(statusEl()?.textContent).toContain('0:11')
      expect(messageTraversals).toBe(traversalsAfterMount)
    } finally {
      view.unmount()
      restoreIo()
      vi.useRealTimers()
    }
  })
})

describe('the dispatcher of a task', () => {
  it('is a control only where it leads somewhere', () => {
    const person = { id: 'lead', name: '研发统筹' }
    const reachLead = vi.fn()
    // No quick chat is offered around these, as on a device that is given none of the Agents.
    for (const props of [{ person }, { person, lead: 'lead' }, { person, lead: 'other', reachLead }]) {
      const { container, unmount } = mount(createElement(DispatcherName, props))
      expect(container.querySelector('button')).toBeNull()
      expect(container.textContent).toBe('研发统筹')
      unmount()
    }
    const { container, unmount } = mount(createElement(DispatcherName, { person, lead: 'lead', reachLead }))
    act(() => container.querySelector('button')!.click())
    expect(reachLead).toHaveBeenCalledOnce()
    unmount()
  })
})

describe('ProjectSettings dispatch level', () => {
  const lead = {
    id: 'agt_lead',
    name: '研发统筹',
    avatar: { kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'coral', icon: 'orca', tone: 'tint' },
    available: true,
    canDispatchCode: true,
    revision: 1,
  }
  const open = (dispatchMode: 'always' | 'smart' | 'defaults', canManage: boolean) => {
    const shell = {
      api: vi.fn(),
      snapshot: { ...snapshot([]), customAgents: [lead] },
      submission: { choice: {} },
      catalog,
      computer: '本机',
    } as unknown as ShellState
    const coordinator = { agentId: lead.id, name: lead.name, dispatchMode, canDispatch: true, sharePersonalMemory: false }
    const control = {
      id: 'web',
      coordinator,
      detail: {
        projectId: 'web',
        revision: 1,
        milestone: 2,
        goal: '',
        memoryCount: 0,
        memories: [],
        messages: [],
        history: [],
        coordinator,
      },
      canManage,
      canWrite: true,
      disabled: false,
    } as unknown as ProjectController
    return mount(createElement(ProjectSettings, { shell, control, initial: 'role', onPage: vi.fn(), close: vi.fn(), history: vi.fn() }))
  }
  const text = () => document.body.textContent
  /** The sentences on the page, without the hint its label keeps for a hover, focus or press and hold. */
  const said = () => Array.from(document.querySelectorAll('.pj-settings p'), p => p.textContent).join('\n')
  const { smart, defaults } = LEVEL_COPY.levels

  it('names the saved level only in its picker and warns while a looser one is being given', () => {
    const view = open('smart', true)
    try {
      const picker = document.querySelector<HTMLSelectElement>('.pj-select-input')!
      expect(picker.getAttribute('aria-label')).toBe(LEVEL_COPY.group)
      expect(picker.selectedOptions[0]!.textContent).toBe(smart.title)
      expect(text().split(smart.title)).toHaveLength(2)
      expect(said()).not.toContain(smart.description)
      expect(document.querySelector('.pj-warning')).toBeNull()

      const choose = (value: string) =>
        act(() => {
          picker.value = value
          picker.dispatchEvent(new Event('change', { bubbles: true }))
        })
      choose('defaults')
      expect(document.querySelector('.pj-warning')!.textContent).toBe(defaults.description)
      expect(said()).toContain(LEVEL_COPY.press)
      choose('always')
      expect(document.querySelector('.pj-warning')).toBeNull()
      expect(said()).not.toContain(LEVEL_COPY.press)
    } finally {
      view.unmount()
    }
  })

  it('reads the level and its rule out to a device that may not change it', () => {
    const view = open('defaults', false)
    try {
      expect(document.querySelector('.pj-select-input')).toBeNull()
      expect(text().split(defaults.title)).toHaveLength(2)
      expect(text()).toContain(defaults.description)
      expect(text()).toContain(LEVEL_COPY.press)
      expect(document.querySelector('.pj-warning')).toBeNull()
    } finally {
      view.unmount()
    }
  })
})
