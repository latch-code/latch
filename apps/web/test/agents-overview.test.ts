// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, AutomationSummary, CustomAgentSummary, TaskSummary } from '@latch-code/protocol'
import { AgentsHome } from '../src/agents/AgentsHome.tsx'
import { needsYouOf } from '../src/needsYouList.ts'
import { setPreference } from '../src/preferences.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

/*
 * The overview holds three things in every layout: what needs the person, what runs, and the chats to go on with. The
 * rest waits in one fold under them, which says what is inside and opens by itself for what went wrong.
 */

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 14, 10, 0) - minutes * 60_000).toISOString()
const agent = (id: string, name: string): CustomAgentSummary =>
  ({
    id,
    name,
    description: `${name}的职责`,
    harnessId: 'standard',
    mode: 'agent',
    skillCount: 0,
    revision: 1,
    memoryCount: 0,
    sessionCount: 1,
    available: true,
    canAutomate: true,
    avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' },
  }) as CustomAgentSummary
const chat = (id: string, owner: string, extra: Partial<TaskSummary> = {}): TaskSummary =>
  ({
    id,
    title: `对话 ${id}`,
    status: 'idle',
    updatedAt: at(5),
    harnessId: 'standard',
    agent: { customAgentId: owner },
    ...extra,
  }) as TaskSummary
const schedule = (id: string, state: 'completed' | 'failed'): AutomationSummary =>
  ({
    id,
    name: `定时 ${id}`,
    customAgentId: 'man',
    schedule: { kind: 'daily', time: '09:30' },
    notify: true,
    enabled: true,
    state: 'ready',
    revision: 1,
    nextRunAt: '2099-12-07T09:30:00.000Z',
    lastRun: { id: `run-${id}`, state, trigger: 'schedule', at: at(30) },
  }) as unknown as AutomationSummary
const room = {
  id: 'room',
  title: '发布前核对',
  memberIds: ['man', 'rev'],
  archived: false,
  status: 'idle',
  createdAt: at(50),
  updatedAt: at(40),
  revision: 1,
}

const drafts = (saved: Record<string, string> = {}) => ({
  peek: (id: string) => saved[id] ?? '',
  save: (id: string, text: string) => void (saved[id] = text),
  remove: (id: string) => void delete saved[id],
})

const catalog = {
  features: { singleAgentChat: true, teamPresets: true },
  harnesses: [],
  providers: [],
  workspaces: [],
  defaults: {},
}

const shell = (snapshot: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): ShellState => {
  const state = {
    tasks: [chat('m1', 'man'), chat('r1', 'rev', { updatedAt: at(50) })],
    approvals: [],
    automations: [],
    customAgents: [agent('man', '小满'), agent('rev', '审阅')],
    agentChats: { man: { state: 'ready', sessionId: 'm1' }, rev: { state: 'ready', sessionId: 'r1' } },
    catalog,
    tasksComplete: true,
    device: { id: 'd1', dataScope: 'all', scopes: ['view', 'run'], status: 'active' },
    ...snapshot,
  }
  return {
    snapshot: state,
    needsYouHere: needsYouOf([], state as unknown as AppSnapshot),
    catalog,
    connection: 'connected',
    route: { entry: 'agents' },
    selectedId: null,
    stopping: new Set<string>(),
    statuses: new Map(),
    now: Date.UTC(2026, 10, 14, 10, 0),
    access: { scopes: new Set(['view', 'run']) },
    preferences: { computerOrder: [] },
    chatUnread: { count: 0, readingKey: undefined, seen: { baseline: at(60), seen: {}, advance: () => {} } },
    agentRemovals: { state: null, held: false, saving: false },
    submission: { pending: null, sending: false, isTargetBusy: () => false },
    delegation: { sending: false, pending: null, pendingFor: () => null, sendingFor: () => false, isBusy: () => false },
    firstChatDraftScope: 'd1',
    firstChatDrafts: drafts(),
    hasSessionDraft: () => false,
    api: { scope: 'local' },
    agentMentions: { source: null, targets: [], rows: [] },
    lifecycle: {},
    audit: {},
    openMyAgent: vi.fn(),
    openSettings: vi.fn(),
    choose: vi.fn(),
    ...extra,
  } as unknown as ShellState
}

let root: Root | undefined
let host: HTMLElement | undefined
const mount = (state: ShellState, props: { compact?: boolean; footer?: string } = {}) => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  act(() => root!.render(createElement(AgentsHome, { shell: state, ...props })))
  return host
}
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  host?.remove()
  host = undefined
  setPreference('botWordsDismissed', undefined)
})

const fold = (page: HTMLElement) => page.querySelector<HTMLElement>('[data-group="more"]')
const header = (page: HTMLElement) => fold(page)!.querySelector<HTMLButtonElement>('.ui-fold-header')!
/** The labelled blocks of the page itself, in order; what the fold holds is not one of them. */
const blocks = (page: HTMLElement) =>
  [...page.querySelectorAll('.agents-home-content > :is(section, nav)')].map(item => item.getAttribute('aria-label') ?? item.className)

describe('the overview', () => {
  const busy = {
    tasks: [
      chat('m1', 'man', { status: 'waiting-approval', board: { group: 'attention', reason: 'approval' } }),
      chat('r1', 'rev', { status: 'running', runId: 'run', board: { group: 'running' } }),
    ],
    automations: [schedule('daily', 'completed')],
    agentRooms: [room],
  }

  it('shows what needs you, what runs and the chats to go on with, and one fold after them', () => {
    const page = mount(shell(busy))
    expect(blocks(page)).toEqual(['需要你', '正在做', '接着聊', '更多'])
    expect(header(page).getAttribute('aria-expanded')).toBe('false')
    // The rest is in the fold, and nowhere else.
    for (const name of ['最近定时结果', '下次运行']) {
      const found = [...page.querySelectorAll(`section[aria-label="${name}"]`)]
      expect(found, name).toHaveLength(1)
      expect(fold(page)!.contains(found[0]!), name).toBe(true)
    }
    expect(page.querySelectorAll('[data-agent-overview-draft]')).toHaveLength(1)
    expect(fold(page)!.querySelector('[data-agent-overview-draft]')).not.toBeNull()
    expect(header(page).textContent).toContain('1 个定时结果')
    expect(header(page).querySelector('.agent-fold-warn')).toBeNull()
    act(() => header(page).click())
    expect(header(page).getAttribute('aria-expanded')).toBe('true')
    expect(fold(page)!.querySelector('[hidden]')).toBeNull()
  })

  it('names each Agent once: its line opens the chat and one small button its 主页', () => {
    const state = shell()
    const page = mount(state)
    const lines = [...page.querySelectorAll('[data-overview-agent]')]
    expect(lines.map(line => line.getAttribute('data-overview-agent'))).toEqual(['man', 'rev'])
    const [first] = lines
    expect(first!.querySelectorAll('button')).toHaveLength(2)
    act(() => first!.querySelector<HTMLButtonElement>('.agent-overview-chat')!.click())
    expect(state.choose).toHaveBeenCalledWith('m1', undefined)
    act(() => first!.querySelector<HTMLButtonElement>('[aria-label="主页"]')!.click())
    expect(state.openMyAgent).toHaveBeenCalledWith({ id: 'man', tab: 'home' })
  })

  it('opens the fold by itself, and says so in amber, for a scheduled run that went wrong', () => {
    const page = mount(shell({ automations: [schedule('daily', 'failed'), schedule('weekly', 'completed')] }))
    expect(header(page).getAttribute('aria-expanded')).toBe('true')
    act(() => header(page).click())
    expect(header(page).getAttribute('aria-expanded')).toBe('false')
    expect(header(page).querySelector('.agent-fold-warn')?.textContent).toBe('1 个定时结果要核对')
  })

  it('opens on an unsent task draft and stays shut once the person shuts it', () => {
    const state = shell({}, { firstChatDrafts: drafts({ 'overview:man': '整理周报' }) })
    const page = mount(state)
    expect(header(page).getAttribute('aria-expanded')).toBe('true')
    expect(page.querySelector<HTMLTextAreaElement>('[data-agent-overview-draft]')!.value).toBe('整理周报')
    act(() => header(page).click())
    expect(header(page).getAttribute('aria-expanded')).toBe('false')
    expect(header(page).textContent).toContain('任务草稿')
    act(() => root!.render(createElement(AgentsHome, { shell: { ...state } })))
    expect(header(page).getAttribute('aria-expanded')).toBe('false')
  })

  it('opens where the browser’s find or the compose key asks, with no growing box', () => {
    const page = mount(shell())
    const inner = fold(page)!.querySelector('[hidden="until-found"]')!
    act(() => void inner.dispatchEvent(new Event('beforematch')))
    expect(header(page).getAttribute('aria-expanded')).toBe('true')
    expect(inner.parentElement!.hasAttribute('data-immediate')).toBe(true)
    act(() => header(page).click())
    expect(inner.parentElement!.hasAttribute('data-immediate')).toBe(false)
  })

  it('keeps the first run as it is, with the words and 团队编制 in the fold until they are put away', () => {
    const state = shell({ tasks: [], customAgents: [agent('man', '小满')], agentChats: { man: { state: 'empty' } } })
    const page = mount(state)
    expect(page.querySelector('.agents-first-task')?.textContent).toContain('小满')
    expect(page.querySelector('.agent-today')).toBeNull()
    expect(header(page).getAttribute('aria-expanded')).toBe('false')
    expect(header(page).textContent).toContain('团队编制')
    act(() => header(page).click())
    const press = (name: string) => [...fold(page)!.querySelectorAll('button')].find(item => item.textContent === name)!
    act(() => press('知道了').click())
    expect(page.querySelector('[data-bot-words]')).toBeNull()
    expect(header(page)).not.toBeNull()
    act(() => press('团队编制').click())
    expect(state.openSettings).toHaveBeenCalledWith('teams')
  })

  it('draws no fold with nothing in it', () => {
    setPreference('botWordsDismissed', true)
    const page = mount(shell({ tasks: [], customAgents: [], agentChats: {} }))
    expect(page.querySelector('[data-empty="agents"]')).not.toBeNull()
    expect(fold(page)).toBeNull()
  })

  it('keeps the same order on a phone, with 全部对话 at the end of the fold', () => {
    const page = mount(shell(busy), { compact: true, footer: '全部对话' })
    expect(blocks(page)).toEqual(['需要你', '正在做', '我的 Agent', '更多'])
    expect(page.querySelector('[data-overview-agent]')).toBeNull()
    expect(fold(page)!.querySelector('.agent-wb-more-body')!.textContent.endsWith('全部对话')).toBe(true)
  })
})
