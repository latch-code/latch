// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, AutomationSummary, CustomAgentSummary, TaskSummary } from '@latch-code/protocol'
import { AgentsHome } from '../src/agents/AgentsHome.tsx'
import { needsYouCount } from '../src/core/needsYou.ts'
import type { NotificationCenterEntry } from '../src/core/notificationCenter.ts'
import { needsYouOf } from '../src/needsYouList.ts'
import { setPreference } from '../src/preferences.ts'
import { placeWaits } from '../src/shell/spaces.ts'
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

describe('the place’s mark and what the overview lists', () => {
  const waits = (reason: string, extra: object = {}) => ({ board: { group: 'attention', reason, ...extra } }) as Partial<TaskSummary>
  const code = (id: string, extra: Partial<TaskSummary> = {}) =>
    ({ id, title: `会话 ${id}`, status: 'idle', updatedAt: at(5), harnessId: 'standard', workspaceId: 'web', ...extra }) as TaskSummary
  const ask = (id: string) => ({ id: `a-${id}`, sessionId: id, toolName: 'write_file', requestedAt: at(3), reason: 'write' })
  const work = (id: string, sessionIds: string[], group: string, extra: object = {}) => ({
    id,
    title: `待办 ${id}`,
    projectId: 'web',
    sessionIds,
    board: { group },
    revision: 1,
    createdAt: at(9),
    updatedAt: at(5),
    ...extra,
  })
  const sent = (target: string | undefined, status: string, extra: object = {}) => ({
    id: `h-${target ?? status}`,
    sourceSessionId: 'm1',
    ...(target ? { targetSessionId: target } : {}),
    status,
    returnScope: 'summary',
    agentDispatched: true,
    updatedAt: at(5),
    ...extra,
  })
  const reply = (id: string, sessionId: string, agentId: string) => ({ id, agentId, sessionId, turnRequestId: 'r', revision: 1 })
  const follow = (agentId: string, sessionId: string, kind: 'result' | 'attention') => ({
    id: 'f',
    agentId,
    projectId: 'web',
    sessionIds: [sessionId],
    events: 'both',
    duration: 'manual',
    createdAt: at(9),
    notices: [{ id: 'n', sessionId, kind, at: at(5), runId: 'run' }],
  })
  const lead = (extra: object) => ({ projectId: 'web', revision: 1, milestone: 1, memoryCount: 0, ...extra })
  const notice = (extra: Partial<NotificationCenterEntry>): NotificationCenterEntry => ({
    eventId: 'aps:1',
    category: 'problem',
    kind: 'schedule-paused',
    at: at(5),
    active: true,
    unread: true,
    ...extra,
  })
  const chats = [chat('m1', 'man'), chat('r1', 'rev')]
  const waiting = { status: 'waiting-approval', ...waits('approval') } as Partial<TaskSummary>
  const everywhere = { features: { ...catalog.features, agentRooms: true, workItems: true, agentReach: true, sessionFollows: true } }

  type Case = {
    snapshot: Record<string, unknown>
    notices?: NotificationCenterEntry[]
    /** The two dots, and how many things the overview counts. */
    marks: [code: boolean, agents: boolean]
    counted: number
    /** What the one row, or each, says. */
    rows?: string[]
  }
  const cases: Record<string, Case> = {
    'an Agent’s own chat': {
      snapshot: { tasks: [chat('m1', 'man', { status: 'running', pendingQuestions: 1, ...waits('question') })] },
      marks: [false, true],
      counted: 1,
      rows: ['对话 m1'],
    },
    'a request in an archived chat': {
      snapshot: { tasks: [...chats, chat('old', 'man', { ...waiting, archived: true })], approvals: [ask('old')] },
      marks: [false, true],
      counted: 1,
      rows: ['对话 old小满需要你审批'],
    },
    'a request in an archived Code session, which no list of Code has': {
      snapshot: { tasks: [...chats, code('old', { ...waiting, archived: true })], approvals: [ask('old')] },
      marks: [false, false],
      counted: 0,
    },
    'a chat only a notice speaks of': {
      snapshot: { tasks: chats },
      notices: [notice({ eventId: 'prp:1', category: 'decision', kind: 'proposal-ready', sessionId: 'm1', isAgentSpace: true })],
      marks: [false, true],
      counted: 1,
      rows: ['对话 m1小满团队分工草案已就绪，需要你确认'],
    },
    'a Code session': {
      snapshot: {
        tasks: [...chats, code('own', { ...waits('approval', { card: true }), status: 'waiting-approval' })],
        approvals: [ask('own')],
      },
      marks: [true, false],
      counted: 0,
    },
    'a Code session an Agent dispatched': {
      snapshot: {
        tasks: [...chats, code('job', { ...waits('question', { card: true }), status: 'running', pendingQuestions: 1 })],
        handoffs: [sent('job', 'started')],
      },
      marks: [true, false],
      counted: 1,
      rows: ['会话 job'],
    },
    'a 待办 whose other session waits': {
      snapshot: {
        tasks: [
          ...chats,
          code('own', { ...waits('approval', { card: true }), status: 'waiting-approval' }),
          code('job', { status: 'running', board: { card: true, group: 'running' } }),
        ],
        approvals: [ask('own')],
        handoffs: [sent('job', 'started')],
        items: [work('both', ['own', 'job'], 'attention')],
      },
      marks: [true, false],
      counted: 0,
    },
    'a delivery to check': {
      snapshot: {
        tasks: [...chats, code('done', { board: { card: true, group: 'deliver' } })],
        items: [work('check', ['done'], 'deliver', { dispatchedSessionIds: ['done'] })],
      },
      marks: [false, false],
      counted: 0,
    },
    'a step of a project': {
      snapshot: { projectCoordinators: [lead({ governancePending: true, proposals: [{ id: 'p', title: '提议', state: 'open' }] })] },
      marks: [true, false],
      counted: 0,
    },
    'a chat room': {
      snapshot: { agentRooms: [{ ...room, decision: { id: 'q', at: at(5), count: 1 } }] },
      marks: [false, true],
      counted: 1,
      rows: ['发布前核对'],
    },
    'a chat room whose member asks on another computer': {
      snapshot: { agentRooms: [room] },
      notices: [notice({ eventId: 'host:box:wait:1', category: 'decision', kind: 'approval', roomId: 'room', sessionTitle: '发布前核对' })],
      marks: [false, true],
      counted: 1,
      rows: ['发布前核对需要你审批'],
    },
    'a chat room that is gone': {
      snapshot: {},
      notices: [notice({ eventId: 'lim:room:1', category: 'decision', kind: 'room-limit', roomId: 'gone' })],
      marks: [false, false],
      counted: 0,
    },
    'a reply to review': {
      snapshot: { sourceReplyAttention: [reply('d', 'm1', 'man')] },
      marks: [false, true],
      counted: 1,
      rows: ['1 条待审回复'],
    },
    'a reply left by a deleted Agent': {
      snapshot: { tasks: [...chats, chat('left', 'gone')], sourceReplyAttention: [reply('d', 'left', 'gone')] },
      marks: [false, true],
      counted: 1,
      rows: ['对话 left'],
    },
    'a reply in an archived topic': {
      snapshot: { tasks: [...chats, chat('old', 'man', { archived: true })], sourceReplyAttention: [reply('d', 'old', 'man')] },
      marks: [false, false],
      counted: 0,
    },
    'a followed session’s result': {
      snapshot: { tasks: [...chats, code('watched')], sessionFollows: [follow('man', 'watched', 'result')] },
      marks: [false, false],
      counted: 0,
      rows: ['会话 watched小满跟进提醒 · 新结果'],
    },
    proposals: {
      snapshot: { agentProposals: { man: { pending: 2, at: at(5) } } },
      marks: [false, false],
      counted: 0,
      rows: ['2 条待确认提议'],
    },
    'outside messages held for the owner': {
      snapshot: { agentReach: { rev: { held: 1, at: at(5) } } },
      marks: [false, true],
      counted: 1,
      rows: ['1 条外面来的消息'],
    },
    'a dispatch that did not start': {
      snapshot: { handoffs: [sent(undefined, 'start-failed')] },
      marks: [false, true],
      counted: 1,
      rows: ['任务启动失败'],
    },
    'a paused schedule of an Agent': {
      snapshot: { automations: [{ ...schedule('daily', 'completed'), state: 'paused', enabled: false }] },
      notices: [notice({ automationId: 'daily', sessionTitle: '定时 daily' })],
      marks: [false, true],
      counted: 1,
      rows: ['定时 daily小满定时任务已暂停，需要你检查'],
    },
    'a paused schedule of no Agent': {
      snapshot: { automations: [{ ...schedule('daily', 'completed'), customAgentId: undefined, state: 'paused' }] },
      notices: [notice({ automationId: 'daily', sessionTitle: '定时 daily' })],
      marks: [false, false],
      counted: 0,
    },
    'work sent to another computer from a 待办 in no project': {
      snapshot: { items: [work('away', [], 'running', { projectId: undefined })] },
      notices: [notice({ eventId: 'rwf:1', kind: 'failed', itemId: 'away' })],
      marks: [false, false],
      counted: 0,
    },
  }

  it.each(Object.entries(cases))('agree about %s', (_name, { snapshot, notices = [], marks, counted, rows = [] }) => {
    const base = shell({ ...snapshot, catalog: { ...catalog, ...everywhere } })
    const needsYouHere = needsYouOf(notices, base.snapshot)
    // The page 「需要你」 has it in every case.
    expect(needsYouHere.length).toBeGreaterThan(0)
    expect(Object.values(placeWaits(needsYouHere, true))).toEqual(marks)
    expect(needsYouCount(needsYouHere, { overview: true })).toBe(counted)
    const page = mount({ ...base, needsYouHere } as ShellState)
    const listed = [...page.querySelectorAll('.agents-home-waiting .work-overview-list > li')].map(row => row.textContent)
    expect(listed).toHaveLength(rows.length)
    rows.forEach((words, index) => expect(listed[index]).toContain(words))
    // A place that calls has the thing in its list, and the list is not empty where the number is not zero.
    if (marks[1]) expect(listed.length).toBeGreaterThan(0)
    // Results and proposals keep a readable row even when there is no actionable badge.
    if (counted > 0) expect(listed.length).toBeGreaterThan(0)
    else expect(page.querySelector('.agents-home-waiting .work-overview-group-heading .ui-count')).toBeNull()
  })

  it('opens a follow on its evidence, a room in place, and the rest on the 「需要你」 page', () => {
    const open = (name: string) => {
      const { snapshot, notices = [] } = cases[name]!
      const base = shell(snapshot, { openEvidence: vi.fn(), openAgentRoom: vi.fn(), visitInbox: vi.fn() })
      const needsYouHere = needsYouOf(notices, base.snapshot)
      const page = mount({ ...base, needsYouHere } as ShellState)
      act(() => page.querySelector<HTMLButtonElement>('[data-needs-you]')!.click())
      act(() => root!.unmount())
      root = undefined
      host!.remove()
      return { ...base, key: needsYouHere[0]!.key }
    }
    expect(open('a followed session’s result').openEvidence).toHaveBeenCalledExactlyOnceWith({
      agentId: 'man',
      sessionId: 'watched',
      noticeId: 'n',
    })
    expect(open('a chat room whose member asks on another computer').openAgentRoom).toHaveBeenCalledExactlyOnceWith('room')
    const paused = open('a paused schedule of an Agent')
    expect(paused.visitInbox).toHaveBeenCalledExactlyOnceWith(paused.key)
  })

  it('leaves a chat this page is stopping to 「正在做」', () => {
    const state = shell({ tasks: [chat('m1', 'man', waiting)], approvals: [ask('m1')] }, { stopping: new Set(['m1']) })
    expect(blocks(mount(state))).not.toContain('需要你')
  })
})
