// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  GENERAL_AGENT_ID,
  waitKindOf,
  type AppSnapshot,
  type BoardPlace,
  type ComputerSummary,
  type CustomAgentSummary,
  type GeneralAgentSummary,
  type HostCatalog,
  type HandoffSummary,
  type TaskSummary,
  type WorkItemSummary,
} from '@latch-code/protocol'
import { externalTopics, groupExternalTopics } from '../src/agents/ExternalMessages.tsx'
import { conversationRows, indexConversations } from '../src/agents/externalNavigation.ts'
import { AgentsSpaceList, currentAgent, faceState, hasChatDraft, RosterMark } from '../src/agents/AgentsSpaceList.tsx'
import { buildRemoteFeedItems, RemoteUnifiedRow } from '../src/agents/ComputerAgents.tsx'
import { delegatedAttention, delegatedPrompt } from '../src/agents/DelegatedAttention.tsx'
import { AgentsHome, agentsHomeData, todayBrief } from '../src/agents/AgentsHome.tsx'
import { needsYouOf } from '../src/needsYouList.ts'
import { currentLocale, setLocale } from '../src/core/i18n.ts'
import { agentSnapshot } from './agentSnapshot.ts'
import { chatOwnerForRun } from '../src/agents/model.ts'
import { latestChatReturn } from '../src/agents/workbench.ts'
import { followUpDraft, nextWorkItem } from '../src/agents/FollowUp.tsx'
import { OverviewRoster, type OverviewEntry } from '../src/agents/OverviewRoster.tsx'
import { hasAgentTopics } from '../src/agents/AgentTopics.tsx'
import { addressee, agentsOverview, defaultAddressee, rosterRows, rosterTopics, topicState, waitingTopic } from '../src/agents/roster.ts'
import { TopicFrame } from '../src/agents/TopicFrame.tsx'
import { shellOverview, shellSidebarLinks, SidebarTools } from '../src/shell/SpaceNav.tsx'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

const at = (minute: number) => new Date(Date.UTC(2026, 10, 14, 9, minute)).toISOString()

const agent = (id: string, name: string, extra: Partial<CustomAgentSummary> = {}): CustomAgentSummary => ({
  id,
  name,
  description: `${name}做的事`,
  harnessId: 'standard',
  mode: 'agent',
  avatar: { kind: 'face', bracket: 'curly', eyes: 'dot', hue: 'pine' },
  revision: 1,
  skillCount: 0,
  memoryCount: 0,
  sessionCount: 0,
  available: true,
  canAutomate: true,
  ...extra,
})

/** The group the Host gives a topic with no markers: what a live run waits on, a live run, an unopened failure, or done. */
const placed = (task: TaskSummary): BoardPlace => {
  const wait = waitKindOf(task)
  if (wait) return { group: 'attention', reason: wait }
  if (task.status === 'running' || task.status === 'waiting-approval') return { group: 'running' }
  if (task.status === 'failed' || task.runOutcome === 'failed') return { group: 'attention', reason: 'failed' }
  return { group: 'done' }
}

const topic = (id: string, owner: string, minute: number, extra: Partial<TaskSummary> = {}): TaskSummary => {
  const task: TaskSummary = {
    harnessId: 'standard',
    id,
    title: `对话 ${id}`,
    status: 'idle',
    updatedAt: at(minute),
    ...(owner === 'general' ? { generalChat: true } : { agent: { customAgentId: owner } }),
    ...extra,
  }
  return extra.board ? task : { ...task, board: placed(task) }
}

const live = (activity: NonNullable<TaskSummary['live']>['activity']) => ({ activity, since: at(0) }) as NonNullable<TaskSummary['live']>

const snapshot = (
  tasks: TaskSummary[],
  agents: CustomAgentSummary[] | undefined,
  approvals: string[] = [],
  general?: GeneralAgentSummary,
) =>
  ({
    tasks,
    customAgents: agents,
    approvals: approvals.map(sessionId => ({ sessionId })),
    ...(general ? { generalAgent: general } : {}),
  }) as unknown as Pick<AppSnapshot, 'tasks' | 'approvals' | 'customAgents' | 'generalAgent'>

/** 通用 as a Host that kept one sends it, beside the list. */
const kept = (extra: Partial<CustomAgentSummary> = {}) => agent(GENERAL_AGENT_ID, '通用', extra) as GeneralAgentSummary

const todo = (id: string, sessionId: string, extra: Partial<WorkItemSummary> = {}): WorkItemSummary => ({
  id,
  title: '核对耗时',
  from: { proposalId: 'proposal', sessionId },
  sessionIds: [],
  createdAt: at(5),
  updatedAt: at(6),
  revision: 1,
  board: { group: 'todo' },
  ...extra,
})
const boardCatalog: HostCatalog = {
  harnesses: [],
  providers: [],
  workspaces: [],
  defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'default' },
  features: { singleAgentChat: true, workItems: true },
}
const followUpSnapshot = (...items: WorkItemSummary[]): AppSnapshot => ({
  ...agentSnapshot(),
  ...snapshot(
    [topic('a1', 'a', 3), topic('a2', 'a', 7), topic('b1', 'b', 6), topic('old', 'b', 5, { archived: true })],
    [agent('a', '校对'), agent('b', '晨报')],
  ),
  agentChats: { a: { state: 'ready', sessionId: 'a2' }, b: { state: 'ready', sessionId: 'b1' } },
  catalog: boardCatalog,
  tasksComplete: true,
  items,
})

describe('opening the fixed chat from an automated run', () => {
  it('navigates only to the locally confirmed owner with no content or borrowed destination', () => {
    const base = followUpSnapshot()
    const run = topic('run', 'a', 8, { automationId: 'daily' })
    const wake = topic('event', 'b', 8, {
      wake: { source: 'github', kind: 'ci', repo: 'example/docs', url: 'https://github.com/example/docs/actions' },
    })
    const runs = { ...base, tasks: [...base.tasks, run, wake] }
    const owner = (changes: Partial<AppSnapshot>) => chatOwnerForRun({ ...runs, ...changes }, run.id)
    expect(owner({})).toBe('a')
    expect(chatOwnerForRun(runs, wake.id)).toBe('b')
    expect(chatOwnerForRun(runs, 'a1')).toBeUndefined()
    expect(owner({ agentChats: { a: { state: 'empty' } } })).toBe('a')
    expect(owner({ agentChats: { a: { state: 'starting' } } })).toBeUndefined()
    for (const sessionId of ['old', 'b1', 'run', 'missing']) {
      expect(owner({ agentChats: { a: { state: 'ready', sessionId } } })).toBeUndefined()
    }
    expect(owner({ customAgents: [] })).toBeUndefined()
    expect(owner({ customAgents: [agent('a', '校对', { available: false })] })).toBeUndefined()
    expect(owner({ tasksComplete: undefined })).toBeUndefined()
    expect(owner({ device: { ...base.device, scopes: ['view'] } })).toBeUndefined()
    expect(owner({ device: { ...base.device, dataScope: 'work' } })).toBeUndefined()
  })
})

describe('return evidence for the latest chat', () => {
  it('only offers the latest confirmed dispatch from the present local chat to a full, current viewer', () => {
    const since = '2026-12-07T10:06:00.000Z'
    const source = topic('a2', 'a', 7)
    const code: TaskSummary = { id: 'returned-code', status: 'idle', updatedAt: since, harnessId: 'standard', title: 'Review' }
    const receipt: HandoffSummary = {
      id: 'done',
      sourceSessionId: source.id,
      targetSessionId: code.id,
      agentDispatched: true,
      status: 'returned',
      returnScope: 'summary-and-evidence',
      updatedAt: since,
      agentDelivery: { state: 'sent', since },
    }
    const base = { ...followUpSnapshot(), tasks: [source, code], handoffs: [receipt] }
    const result = (change: Partial<AppSnapshot>) => latestChatReturn({ ...base, ...change }, 'a')
    expect(result({})?.handoff.id).toBe(receipt.id)
    expect(result({ device: { ...base.device, dataScope: 'work' } })).toBeUndefined()
    expect(result({ device: { ...base.device, scopes: [] } })).toBeUndefined()
    const partial: AppSnapshot = { ...base }
    delete partial.tasksComplete
    expect(latestChatReturn(partial, 'a')).toBeUndefined()
    expect(result({ agentChats: {} })).toBeUndefined()
    expect(result({ tasks: [source] })).toBeUndefined()
    expect(result({ tasks: [source, { ...code, archived: true }] })).toBeUndefined()
    expect(result({ tasks: [source, { ...code, status: 'running' }] })).toBeUndefined()
    expect(result({ tasks: [source, { ...code, agent: source.agent! }] })).toBeUndefined()
    for (const change of [
      { status: 'starting' },
      { status: 'closed' },
      { status: 'started' },
      { status: 'start-unknown' },
      { hasDeliveryDraft: true },
      { returnScope: 'none' },
      { agentDelivery: { state: 'carry', since } },
      { agentDelivery: { state: 'waiting', since } },
      { agentDelivery: { state: 'dropped', since } },
    ] as const)
      expect(result({ handoffs: [receipt, { ...receipt, ...change, id: 'new' }] })).toBeUndefined()
  })
})

describe('follow-up for a real accepted to-do', () => {
  it('uses explicit priority first, then the current chat and open items whose sessions have settled', () => {
    const recent = todo('todo', 'a2')
    const other = todo('other', 'b1')
    const review = todo('review', 'a2', { sessionIds: ['a1'], board: { group: 'deliver', reason: 'settled' } })
    expect(nextWorkItem(followUpSnapshot(other), 'a2')).toBeUndefined()
    expect(nextWorkItem(followUpSnapshot(other, recent), 'a2')).toMatchObject({ item: recent, name: '校对' })
    expect(nextWorkItem(followUpSnapshot(recent, review), 'a2')?.item).toBe(review)
    expect(nextWorkItem(followUpSnapshot(recent, review, { ...other, priority: 'high' }), 'a2')?.item.id).toBe('other')
    expect(nextWorkItem(followUpSnapshot(recent, { ...recent, id: 'newer', updatedAt: at(7) }), 'a2')?.item.id).toBe('newer')
  })
  it('quotes just the title to the exact proposing Agent and asks for verification after work is settled', () => {
    const from = { proposalId: 'proposal', sessionId: 'a2', customAgentId: 'a' }
    const item = todo('a', 'a2', { from, note: 'Only visible on the board', title: 'Check "pay"' })
    const next = followUpDraft(item, 'a')
    expect(next).toContain(JSON.stringify(item.title))
    expect(next).toContain('先不要执行')
    expect(next).not.toContain(item.note)
    expect(followUpDraft({ ...item, board: { group: 'deliver', reason: 'settled' } }, 'a')).toContain('缺少的证据')
    expect(followUpDraft(item, 'b')).toBeUndefined()
    for (const unsafe of [
      todo('old', 'a2'),
      { ...item, from: { ...from, external: true as const } },
      { ...item, title: '1\n2' },
      { ...item, title: 'a\u202eb' },
      { ...item, title: '@another' },
      { ...item, title: 'https://example.org/?token=abcdefghij' },
    ])
      expect(followUpDraft(unsafe, 'a')).toBeUndefined()
  })

  it('ignores unverified links, closed tasks and stale scopes even when a label is identical', () => {
    const item = todo('a', 'a2')
    const hidden = followUpSnapshot(item)
    for (const entry of [
      todo('redacted', ''),
      todo('retired', 'a1'),
      todo('archived', 'old'),
      todo('gone', 'unknown'),
      { ...item, from: { proposalId: 'old', sessionId: 'a2', customAgentId: 'b' } },
      todo('external', 'a2', { from: { proposalId: 'web', sessionId: 'a2', external: true } }),
      todo('closed', 'a2', { closedAt: at(8) }),
      todo('low', 'a2', { priority: 'low' }),
      todo('not-finished', 'a2', { sessionIds: ['a1'], board: { group: 'running' } }),
      todo('unverified', 'a2', { sessionIds: ['missing'], board: { group: 'deliver', reason: 'settled' } }),
    ])
      expect(nextWorkItem(followUpSnapshot(entry), 'a2')).toBeUndefined()
    const partial = { ...hidden }
    delete partial.tasksComplete
    const excluded: AppSnapshot[] = [
      partial,
      { ...hidden, device: { ...hidden.device, scopes: [] } },
      { ...hidden, device: { ...hidden.device, dataScope: 'work' } },
      { ...hidden, customAgents: [] },
      { ...hidden, customAgents: [agent('a', '校对', { workComputer: { hostId: 'remote', agentId: 'a' } })] },
      { ...hidden, tasks: [topic('a2', 'a', 1, { status: 'running' })] },
      { ...hidden, agentChats: {} },
      { ...hidden, catalog: { ...boardCatalog, features: { singleAgentChat: true } } },
    ]
    for (const state of excluded) expect(nextWorkItem(state, 'a2')).toBeUndefined()
  })
})

/** The shell's one 「需要你」 list, from the snapshot it is drawn with. */
const withNeeds = (shell: ShellState): ShellState => ({
  ...shell,
  needsYouHere: needsYouOf([], { ...shell.snapshot, approvals: shell.snapshot.approvals ?? [] }),
})

describe('the roster of 我的 Agent', () => {
  it('only marks resumable drafts for the current, visible personal chat', () => {
    const state = snapshot(
      [topic('mine', 'a', 1), topic('past', 'b', 2, { archived: true })],
      [agent('a', '晨报'), agent('b', '校对'), agent('c', '计划')],
    )
    const rows = rosterRows(state)
    const shell = {
      snapshot: {
        ...state,
        device: { dataScope: 'all' },
        catalog: { features: { singleAgentChat: true } },
        agentChats: { a: { state: 'ready', sessionId: 'mine' }, b: { state: 'ready', sessionId: 'past' }, c: { state: 'empty' } },
      },
      access: { scopes: new Set(['view', 'run']) },
      delegation: { isBusy: () => false },
      hasSessionDraft: (id: string) => ['mine', 'past'].includes(id),
      firstChatDrafts: { peek: (id: string) => (id === 'c' ? '一半' : ' ') },
    } as unknown as ShellState
    const row = (id: string) => rows.find(item => item.id === id)!
    expect(hasChatDraft(shell, row('a'))).toBe(true)
    expect(hasChatDraft(shell, row('c'))).toBe(true)
    expect(hasChatDraft(shell, row('b'))).toBe(false)
    expect(hasChatDraft({ ...shell, delegation: { ...shell.delegation, isBusy: () => true } }, row('c'))).toBe(false)
    expect(hasChatDraft({ ...shell, access: { ...shell.access, scopes: new Set(['view']) } }, row('a'))).toBe(false)
    expect(
      hasChatDraft({ ...shell, snapshot: { ...shell.snapshot, agentChats: { a: { state: 'ready', sessionId: 'other' } } } }, row('a')),
    ).toBe(false)
  })
  it('separates approvals, questions and other destinations without double counting a waiting session', () => {
    const both = topic('both', 'man', 2, { status: 'waiting-approval', pendingQuestions: 2 })
    const question = topic('answer', 'man', 3, { status: 'waiting-approval', pendingQuestions: 1 })
    const failure = topic('failed', 'man', 4, { status: 'failed' })
    expect(todayBrief([both, question, failure], new Set([both.id]), 4, 2)).toBe(
      '1 个对话需要你审批 · 1 个对话需要你回答 · 2 项待查看 · 2 项进行中',
    )
    expect(todayBrief([], new Set(), 0, 0)).toBe('')
  })
  it('shows only a current signed-in approval summary, with its risk, never raw arguments or stale detail', () => {
    const target = topic('child', 'man', 3, { status: 'waiting-approval' })
    const shell = {
      snapshot: {
        device: { scopes: ['view'], dataScope: 'all' },
        tasks: [target],
        approvals: [
          {
            id: 'ap',
            sessionId: target.id,
            toolName: 'write_file',
            tool: { toolTitle: '写入文件', input: '{"path":"private-input.txt"}', locations: ['README.md'] },
          },
        ],
      },
      connection: 'connected',
      statuses: new Map(),
      gateFor: () => ({ kind: 'R2', badge: { label: '高风险', tone: 'err' } }),
    } as unknown as ShellState
    expect(delegatedPrompt(shell, target)).toMatchObject({ text: '写入文件 README.md', danger: true, label: '高风险' })
    const noPath = {
      ...shell,
      snapshot: {
        ...shell.snapshot,
        approvals: [{ ...shell.snapshot.approvals[0]!, tool: { toolTitle: '写入文件', input: '{"path":"private-input.txt"}' } }],
      },
    }
    expect(delegatedPrompt(noPath, target).text).not.toContain('private-input')
    expect(delegatedPrompt({ ...shell, connection: 'offline' }, target).text).toBeUndefined()
    const restricted = { ...shell, snapshot: { ...shell.snapshot, device: { ...shell.snapshot.device, dataScope: 'work' as const } } }
    expect(delegatedPrompt(restricted, target).text).toBeUndefined()
    const unknown = { ...shell, statuses: new Map([['ap', { uncertain: true }]]) } as unknown as ShellState
    expect(delegatedPrompt(unknown, target)).toMatchObject({ action: '核对结果', label: '审批结果尚未确认' })
    expect(delegatedPrompt(unknown, target).text).toBeUndefined()
    const laterUnknown = {
      ...unknown,
      snapshot: { ...unknown.snapshot, approvals: [{ ...shell.snapshot.approvals[0], id: 'first' }, ...shell.snapshot.approvals] },
    }
    expect(delegatedPrompt(laterUnknown, target).text).toBeUndefined()
    const withDiff = {
      ...shell,
      snapshot: {
        ...shell.snapshot,
        approvals: [{ ...shell.snapshot.approvals[0], tool: { toolTitle: '写入文件', diffs: [{ path: 'notes.md', newText: 'hidden' }] } }],
      },
    }
    expect(delegatedPrompt(withDiff, target).text).toBe('写入文件 notes.md')
  })

  const agents = [agent('man', '小满'), agent('zhou', '老周'), agent('review', '审阅')]

  it('has one row per Agent in the Host’s order, then a kept 通用, each with its open topics newest first', () => {
    const rows = rosterRows(
      snapshot(
        [
          topic('m1', 'man', 1),
          topic('m2', 'man', 5),
          topic('m3', 'man', 3, { archived: true }),
          topic('g1', 'general', 2),
          topic('c1', '', 9, { agent: undefined }),
        ],
        agents,
        [],
        kept(),
      ),
    )
    expect(rows.map(row => row.name)).toEqual(['小满', '老周', '审阅', '通用'])
    expect(rows[0].topics.map(task => task.id)).toEqual(['m2', 'm1'])
    expect(rows[0].updatedAt).toBe(at(5))
    expect(rows[1].topics).toEqual([])
    expect(rows[3].topics.map(task => task.id)).toEqual(['g1'])
    // None is built in: a Host with no 通用 lists none, and a topic still running from one that is gone is a deleted one's.
    expect(rosterRows(snapshot([], agents)).map(row => row.id)).toEqual(['man', 'zhou', 'review'])
    expect(rosterRows(snapshot([], [])).map(row => row.id)).toEqual([])
    expect(rosterRows(snapshot([topic('g1', 'general', 2, { status: 'running' })], agents)).at(-1)).toMatchObject({
      id: 'general',
      name: '已删除的 Agent',
      gone: true,
    })
  })

  it('says a state only from the topics’ own events: waiting before working, a failure only of the newest topic', () => {
    const rows = rosterRows(
      snapshot(
        [
          topic('m1', 'man', 1, { status: 'running', live: live('command') }),
          topic('m2', 'man', 2, { status: 'waiting-approval', live: live('approval') }),
          topic('z1', 'zhou', 3, { status: 'running', live: live('command') }),
          topic('r1', 'review', 4, { status: 'failed' }),
          topic('g1', 'general', 5),
          topic('g0', 'general', 1, { status: 'failed' }),
        ],
        agents,
        [],
        kept(),
      ),
    )
    expect(rows.map(row => row.state)).toEqual(['waiting', 'running', 'failed', 'idle'])
    expect(rows[0].word).toEqual({ words: '需要你', tone: 'waiting' })
    expect(rows[1].word).toEqual({ words: '在跑命令', tone: 'running' })
    // Nothing reported, nothing said.
    expect(rows[2].word).toBeUndefined()
    expect(rows[3].word).toBeUndefined()
  })

  it('counts an approval listed for a running topic as waiting, as the flag in the switch does', () => {
    const running = topic('m1', 'man', 1, { status: 'running', live: live('tool') })
    expect(topicState(running)).toBe('running')
    expect(topicState(running, new Set(['m1']))).toBe('waiting')
    expect(rosterRows(snapshot([running], agents, ['m1']))[0]!.state).toBe('waiting')
  })

  it('keeps an Agent that cannot start, with the Host’s reason, and still says what its topics do', () => {
    const old = agent('old', '旧版', { available: false, unavailableReason: 'OpenCode 需要 1.2 或更高版本' })
    const bare = agent('bare', '没装', { available: false })
    const rows = rosterRows(
      snapshot(
        [topic('o1', 'old', 1, { status: 'running', live: live('model') })],
        [old, bare],
        [],
        kept({ available: false, unavailableReason: '先接上一个模型服务' }),
      ),
    )
    expect(rows[0]).toMatchObject({ unavailable: 'OpenCode 需要 1.2 或更高版本', state: 'running' })
    expect(rows[1]).toMatchObject({ unavailable: '现在不能开始', state: 'idle' })
    expect(rows[2]).toMatchObject({ id: 'general', unavailable: '先接上一个模型服务' })
    // An available Agent carries no reason.
    expect('unavailable' in rosterRows(snapshot([], agents))[0]).toBe(false)
  })

  it('lists a deleted Agent only while a topic of it still runs or waits for you', () => {
    // Settled topics of a deleted Agent are history: no row.
    const settled = rosterRows(snapshot([topic('x1', 'gone', 1), topic('x2', 'gone', 2), topic('m1', 'man', 3)], agents))
    expect(settled.some(row => row.gone)).toBe(false)
    expect(rosterTopics(settled).map(task => task.id)).toEqual(['m1'])
    // One still running keeps its row, with all of that Agent's open topics under it, until it settles.
    const tasks = [topic('x1', 'gone', 1), topic('x2', 'gone', 2, { status: 'running' }), topic('m1', 'man', 3)]
    const rows = rosterRows(snapshot(tasks, agents))
    const gone = rows.at(-1)!
    expect(gone).toMatchObject({ id: 'gone', name: '已删除的 Agent', gone: true, state: 'running' })
    expect(gone.topics.map(task => task.id)).toEqual(['x2', 'x1'])
  })

  it('keeps every topic in sight while the Host withholds the list of Agents, under a neutral row, never called deleted', () => {
    const tasks = [
      topic('m1', 'man', 3, { status: 'waiting-approval', live: live('approval') }),
      topic('m2', 'man', 1),
      topic('z1', 'zhou', 2, { status: 'running', live: live('command') }),
      topic('g1', 'general', 4),
    ]
    const rows = rosterRows(snapshot(tasks, undefined))
    expect(rows.map(row => [row.id, row.name, row.gone, row.confirming ?? false])).toEqual([
      ['man', 'Agent', false, true],
      ['zhou', 'Agent', false, true],
      ['general', 'Agent', false, true],
    ])
    // What waits for you is still said, and still reachable: every open topic hangs under exactly one row.
    expect(rows.find(row => row.id === 'man')).toMatchObject({ state: 'waiting', word: { words: '需要你' } })
    expect(
      rosterTopics(rows)
        .map(task => task.id)
        .toSorted(),
    ).toEqual(['g1', 'm1', 'm2', 'z1'])
    // A row nobody can name yet is not somebody to address.
    expect(defaultAddressee(rows)).toBeUndefined()
    // Once the list is back the same topics belong to their Agents again.
    expect(rosterRows(snapshot(tasks, agents)).some(row => row.confirming || row.gone)).toBe(false)
  })

  it('opens the approval first when a flagged person has several topics that wait, then the newest, as the 总览 orders them', () => {
    const asks = topic('ask-new', 'man', 9, { status: 'running', pendingQuestions: 1, live: live('model') })
    const approvalOld = topic('approve-old', 'man', 2, { status: 'waiting-approval', live: live('approval') })
    const approvalNew = topic('approve-new', 'man', 5, { status: 'waiting-approval', live: live('approval') })
    const idle = topic('idle', 'man', 10)
    const [row] = rosterRows(snapshot([asks, approvalOld, approvalNew, idle], agents))
    expect(row.topics[0].id).toBe('idle')
    expect(waitingTopic(row)?.id).toBe('approve-new')
    expect(agentsOverview([asks, approvalOld, approvalNew, idle]).attention.map(task => task.id)).toEqual([
      'approve-new',
      'approve-old',
      'ask-new',
    ])
    // Without an approval, the newest question; a stop that has not settled no longer waits; a failure is not a wait.
    expect(waitingTopic({ topics: [asks, idle] })?.id).toBe('ask-new')
    expect(waitingTopic({ topics: [approvalNew, asks] }, new Set(['approve-new']))?.id).toBe('ask-new')
    expect(waitingTopic({ topics: [topic('failed', 'man', 1, { status: 'failed' }), idle] })).toBeUndefined()
  })
})

describe('the space’s own 总览', () => {
  const tasks = [
    topic('wait', 'man', 9, { status: 'waiting-approval', live: live('approval') }),
    topic('ask', 'zhou', 8, { status: 'running', pendingQuestions: 1, live: live('model') }),
    topic('fail', 'review', 7, { status: 'failed' }),
    topic('run', 'zhou', 6, { status: 'running', live: live('command') }),
    topic('done', 'man', 5, { runOutcome: 'completed' }),
    topic('done-old', 'general', 2, { runOutcome: 'completed' }),
    topic('quiet', 'man', 4),
    topic('stopped', 'man', 3, { runOutcome: 'cancelled' }),
    topic('shelved', 'man', 10, { runOutcome: 'completed', archived: true }),
    { ...topic('code', '', 11, { status: 'waiting-approval' }), agent: undefined },
  ] as TaskSummary[]

  it('groups only topics: what waits for you (approvals first) and who works', () => {
    const work = agentsOverview(tasks)
    expect(work.attention.map(task => task.id)).toEqual(['wait', 'ask', 'fail'])
    expect(work.running.map(task => task.id)).toEqual(['run'])
  })

  it('returns each delegated decision once, only from visible active handoffs to a Code session that still needs attention', () => {
    const source = topic('source', 'man', 1)
    const other = topic('other', 'general', 3)
    const code = topic('code', '', 2, { agent: undefined, status: 'waiting-approval' })
    const handoff = {
      id: 'first',
      sourceSessionId: source.id,
      targetSessionId: code.id,
      status: 'started',
      returnScope: 'summary',
      updatedAt: at(2),
    } as const
    const data = {
      tasks: [source, other, code],
      device: { dataScope: 'all' } as AppSnapshot['device'],
      handoffs: [handoff, { ...handoff, id: 'second', sourceSessionId: other.id, updatedAt: at(3) }],
    }
    const none = new Set<string>()
    const selected = delegatedAttention(data, none)
    expect([...selected.values()]).toEqual([{ owner: 'general', target: code }])
    expect(agentsOverview(data.tasks, none, selected).attention.map(task => task.id)).toEqual(['code'])
    expect([...delegatedAttention(data, none, source.id).values()]).toEqual([{ owner: 'man', target: code }])
    expect(delegatedAttention(data, none, 'another-topic').size).toBe(0)
    expect(delegatedAttention({ ...data, tasks: [code] }, none).size).toBe(0)
    expect(delegatedAttention({ ...data, tasks: [source, other] }, none).size).toBe(0)
    expect(delegatedAttention({ ...data, tasks: [source, { ...code, archived: true }] }, none).size).toBe(0)
    expect(delegatedAttention({ ...data, tasks: [source, { ...code, board: { group: 'done' } }] }, none).size).toBe(0)
    expect(delegatedAttention({ ...data, device: { ...data.device, dataScope: 'work' } }, none).size).toBe(0)
    expect(delegatedAttention(data, new Set([code.id])).size).toBe(0)
    for (const status of ['returned', 'closed', 'withdrawn'] as const)
      expect(delegatedAttention({ ...data, handoffs: [{ ...handoff, status }] }, none).size).toBe(0)
  })

  it('keeps a stop that has not settled among those working, and a topic in one group only', () => {
    const work = agentsOverview(tasks, new Set(['wait']))
    expect(work.attention.map(task => task.id)).toEqual(['ask', 'fail'])
    expect(work.running.map(task => task.id)).toEqual(['wait', 'run'])
    const all = [...work.attention, ...work.running].map(task => task.id)
    expect(new Set(all).size).toBe(all.length)
  })

  it('groups by the Host: a failure the person has opened is no longer waiting', () => {
    const opened = topic('opened', 'man', 12, { status: 'failed', board: { group: 'done' } })
    expect(agentsOverview([...tasks, opened]).attention.map(task => task.id)).toEqual(['wait', 'ask', 'fail'])
  })

  it('keeps decisions, unchecked results and active work after deletion but drops settled failures from the overview', () => {
    const records = [
      topic('failed', 'gone', 8, { status: 'failed' }),
      topic('unknown', 'gone', 7, { board: { group: 'attention', reason: 'unknown' } }),
      topic('active', 'gone', 6, { status: 'running' }),
      topic('approval', 'gone', 5, { status: 'waiting-approval' }),
      topic('question', 'gone', 4, { status: 'running', pendingQuestions: 1 }),
      topic('other', 'kept', 3, { status: 'failed' }),
      topic('scheduled', 'gone', 2, { status: 'failed', automationId: 'a1' }),
      topic('linked', 'gone', 1, { status: 'failed', itemId: 'i1' }),
    ]
    const overview = (agents: CustomAgentSummary[] | undefined) =>
      agentsHomeData({ snapshot: snapshot(records, agents) as AppSnapshot, stopping: new Set<string>() })
    const after = overview([agent('kept', '小满')])
    expect(after.attention.map(task => task.id)).toEqual(['approval', 'question', 'unknown', 'other', 'scheduled', 'linked'])
    expect(after.running.map(task => task.id)).toEqual(['active'])
    expect(overview(undefined).attention.map(task => task.id)).toContain('failed')
  })

  it('keeps the chip where it was put: activity elsewhere never changes who the input addresses', () => {
    const agents = [agent('man', '小满'), agent('zhou', '老周')]
    const before = rosterRows(snapshot([topic('m1', 'man', 9), topic('z1', 'zhou', 3)], agents))
    // Picked once, when the 总览 opens.
    const picked = defaultAddressee(before)
    expect(picked).toBe('man')
    // 老周 stirs while the person types to 小满: the default would now be 老周, the chip is not.
    const after = rosterRows(snapshot([topic('m1', 'man', 9), topic('z1', 'zhou', 30, { status: 'running', live: live('tool') })], agents))
    expect(defaultAddressee(after)).toBe('zhou')
    // A more recent background run must not redirect a new draft away from the last fixed chat.
    expect(defaultAddressee(after, 'man')).toBe('man')
    expect(defaultAddressee(after, 'gone')).toBe('zhou')
    expect(addressee(after, picked!)?.id).toBe('man')
    // The person's own pick holds the same way, also when the picked one cannot start now (the input says why).
    expect(addressee(after, 'zhou')?.id).toBe('zhou')
    const blocked = rosterRows(snapshot([], [agent('man', '小满', { available: false })]))
    expect(addressee(blocked, 'man')).toMatchObject({ id: 'man', unavailable: '现在不能开始' })
    // Only when the picked Agent is gone does it move: to the first that can be addressed, 通用 only where it was kept.
    const deleted = rosterRows(snapshot([topic('m1', 'man', 9)], [agent('zhou', '老周')]))
    expect(addressee(deleted, 'man')?.id).toBe('zhou')
    expect(addressee(rosterRows(snapshot([], [], [], kept())), 'man')?.id).toBe('general')
    // With no Agent, or while the list is withheld and its rows are unnamed, nobody is addressed.
    expect(addressee(rosterRows(snapshot([], [])), 'man')).toBeUndefined()
    expect(addressee(rosterRows(snapshot([topic('m1', 'man', 9)], undefined)), 'man')).toBeUndefined()
  })

  it('addresses the Agent last spoken with, else the first one listed, never a deleted one, and nobody on an empty list', () => {
    const agents = [agent('man', '小满'), agent('zhou', '老周')]
    expect(defaultAddressee(rosterRows(snapshot([topic('z1', 'zhou', 9), topic('m1', 'man', 3)], agents)))).toBe('zhou')
    expect(defaultAddressee(rosterRows(snapshot([], agents)))).toBe('man')
    expect(defaultAddressee(rosterRows(snapshot([topic('x1', 'gone', 9)], agents)))).toBe('man')
    expect(defaultAddressee(rosterRows(snapshot([], [])))).toBeUndefined()
    // A kept 通用 is addressed like the others: by when it was last spoken with.
    expect(defaultAddressee(rosterRows(snapshot([topic('g1', 'general', 12), topic('m1', 'man', 3)], agents, [], kept())))).toBe('general')
  })
})

describe('what the rows draw', () => {
  const mark = (props: Parameters<typeof RosterMark>[0]) => renderToStaticMarkup(createElement(RosterMark, props))

  it('ends a row with an icon for the state and nothing at rest', () => {
    expect(mark({ state: 'idle', frozen: false })).toBe('')
    expect(mark({ state: 'waiting', frozen: false, words: '需要你' })).toContain('data-tone="waiting"')
    expect(mark({ state: 'waiting', frozen: false, words: '需要你' })).toContain('aria-label="需要你"')
    expect(mark({ state: 'running', frozen: false, words: '在跑命令' })).toContain('data-tone="running"')
    expect(mark({ state: 'failed', frozen: false })).toContain('aria-label="失败"')
  })

  it('freezes the last state offline: muted, still, and labelled as the last one', () => {
    const frozen = mark({ state: 'running', frozen: true, words: '在跑命令' })
    expect(frozen).toContain('data-tone="neutral"')
    expect(frozen).toContain('上次状态：在跑命令')
    expect(faceState({ state: 'running' }, true)).toBe('idle')
    expect(faceState({ state: 'waiting' }, false)).toBe('waiting')
  })

  it('marks an Agent that cannot start with its reason, and rests its face', () => {
    const html = mark({ state: 'idle', frozen: false, unavailable: 'OpenCode 需要 1.2 或更高版本' })
    expect(html).toContain('不可用：OpenCode 需要 1.2 或更高版本')
    expect(html).toContain('data-tone="neutral"')
    expect(faceState({ state: 'idle', unavailable: '没装' }, false)).toBe('resting')
    // While one of its topics still works, the row says that.
    expect(faceState({ state: 'running', unavailable: '没装' }, false)).toBe('running')
  })

  const tasks = [
    topic('m1', 'man', 9, { title: '今天的晨报', status: 'waiting-approval', live: live('approval') }),
    topic('m2', 'man', 5, { title: '上周没看的 PR' }),
    topic('z1', 'zhou', 7, { status: 'running', live: live('command') }),
  ]
  // The Host's order is not the queue's: 老周 (working) is listed before 小满 (waiting), and 审阅 (idle, newest) first.
  const people = [
    agent('review', '审阅', { harnessId: 'codex' }),
    agent('zhou', '老周', { harnessId: 'codex' }),
    agent('man', '小满', { model: { providerId: 'deepseek', model: 'deepseek-chat' } }),
    agent('long', '一个名字特别特别长的 Agent 用来看省略'),
  ]
  const catalog: HostCatalog = {
    harnesses: [
      {
        id: 'standard',
        agentContext: 'private',
        status: 'ready',
        modes: ['agent', 'chat'],
        level: 'L1',
        capabilities: {
          display: { label: 'Latch 内置', mark: 'latch' },
          models: { owner: 'latch', catalogue: 'live', wires: ['chat-completions', 'anthropic-messages'] },
          permission: { enforcement: 'latch', rejectionNote: true },
          tools: { shell: false, fileMentions: true },
        },
      },
      {
        id: 'codex',
        agentContext: 'first-turn',
        status: 'ready',
        modes: ['agent'],
        level: 'L3',
        editable: true,
        capabilities: {
          display: { label: 'Codex', mark: 'codex' },
          models: { owner: 'harness', catalogue: 'session-check', wires: [] },
          permission: { enforcement: 'harness', rejectionNote: false },
          tools: { shell: true, fileMentions: true },
        },
      },
    ],
    providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'openai-compatible', models: ['deepseek-chat'], defaultModel: 'deepseek-chat' }],
    workspaces: [{ id: 'default', name: 'start', path: '/work' }],
    defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'default', model: { providerId: 'deepseek', model: 'deepseek-chat' } },
  }
  const ENGINE_WORDS = /standard|codex|Codex|Latch 内置|DeepSeek|deepseek|Harness|模型/u
  const shell = (extra: Partial<ShellState> = {}) =>
    ({
      snapshot: {
        ...snapshot([...tasks, topic('r1', 'review', 30)], people),
        device: { id: 'd1', dataScope: 'all' },
        catalog,
      },
      catalog,
      connection: 'connected',
      route: { entry: 'sessions' },
      selectedId: 'm1',
      stopping: new Set<string>(),
      now: Date.UTC(2026, 10, 14, 10, 0),
      access: { scopes: new Set(['run', 'view']) },
      preferences: {},
      chatUnread: { count: 0, readingKey: undefined, seen: { baseline: '2026-11-14T00:00:00.000Z', seen: {}, advance: () => {} } },
      agentRemovals: { state: null, held: false, saving: false },
      ...extra,
    }) as unknown as ShellState
  const list = (extra: Partial<ShellState> = {}) => renderToStaticMarkup(createElement(AgentsSpaceList, { shell: shell(extra) }))

  it('keeps the unread mark attached to the avatar, outside the resume card’s text grid', () => {
    const resume = topic('m1', 'man', 8)
    const state = followUpSnapshot()
    const home = shell({
      snapshot: {
        ...state,
        tasks: [resume],
        automations: [
          {
            id: 'daily',
            name: '定期检查',
            customAgentId: 'man',
            schedule: { kind: 'daily', time: '09:30' },
            notify: true,
            enabled: true,
            state: 'ready',
            revision: 1,
            nextRunAt: '2099-12-07T09:30:00.000Z',
          },
        ],
        customAgents: [agent('man', '小满')],
        agentChats: {
          man: { state: 'ready', sessionId: 'm1', lastMessage: { at: '2099-12-07T08:00:00.000Z', role: 'assistant', preview: '整理好了' } },
        },
      },
      route: { entry: 'agents' },
      selectedId: null,
      access: { ...shell().access, scopes: new Set(['view']) },
    })
    const html = renderToStaticMarkup(createElement(AgentsSpaceList, { shell: home, page: true, resume }))
    // The page's own list of next runs is folded away, so the row says when its Agent runs next.
    expect(html).toContain('space-agent-next')
    expect(html).toContain('aria-description="有新回复"')
    // The row opens the chat, so it carries no second link and no topic line of its own.
    expect(html).not.toMatch(/接着聊|继续对话|继续草稿/u)
    expect(html.match(/class="unified-im-unread"/gu)).toHaveLength(1)
    expect(html.indexOf('unified-im-unread')).toBeLessThan(html.indexOf('unified-im-body'))
  })

  const rowMenu = async (name: string, extra: Partial<ShellState> = {}) => {
    const layer = HTMLElement.prototype
    const missing = (['showPopover', 'hidePopover'] as const).filter(key => !(key in layer))
    for (const key of missing) Object.defineProperty(layer, key, { configurable: true, value: () => {} })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const mount = document.body.appendChild(document.createElement('div'))
    const root = createRoot(mount)
    try {
      await act(async () => root.render(createElement(AgentsSpaceList, { shell: shell(extra) })))
      const trigger = mount.querySelector<HTMLButtonElement>('[aria-label="更多操作：' + name + '"]')
      expect(trigger).not.toBeNull()
      expect(mount.querySelector('[role="menu"]')).toBeNull()
      await act(async () => {
        trigger!.click()
      })
      const menu = mount.querySelector('[role="menu"][aria-label="' + name + ' 的操作"]')
      expect(menu).not.toBeNull()
      return menu!.outerHTML
    } finally {
      await act(async () => root.unmount())
      mount.remove()
      for (const key of missing) Reflect.deleteProperty(layer, key)
      vi.unstubAllGlobals()
    }
  }

  it('keeps the Agent chat separate and steps over one conversation without losing the opened topic', () => {
    const base = shell()
    const pluginTopics = [
      { sessionId: 'm1', receivedAt: at(8) },
      { sessionId: 'm2', receivedAt: at(9) },
    ]
    const snapshot: AppSnapshot = { ...base.snapshot, device: { ...base.snapshot.device, scopes: ['view'] }, pluginTopics }
    const index = indexConversations(
      groupExternalTopics(
        externalTopics(snapshot),
        pluginTopics.map(({ sessionId }) => ({
          sessionId,
          conversationId: 'room',
          kind: 'group',
          title: '编辑组',
          preview: '消息',
          outgoing: false,
          status: 'sent',
        })),
      ),
    )
    expect(currentAgent({ ...base, snapshot })).toBeUndefined()
    expect(index.byOwner.get('man')).toHaveLength(1)
    expect(index.bySession.get('m1')).toBe(index.bySession.get('m2'))
    expect(conversationRows(tasks, index.bySession, null).map(t => t.id)).toEqual(['m2', 'z1'])
    expect(conversationRows(tasks, index.bySession, 'm1').map(t => t.id)).toEqual(['m1', 'z1'])
    const external = {
      ...index,
      markVisible: undefined,
      seen: { baseline: at(0), seen: { m1: at(8) } },
      loading: false,
      failed: false,
      reload: () => {},
    }
    const open = list({ snapshot, external })
    expect(open).toContain('编辑组')
    expect(open).toContain('aria-label="未读"')
    expect(open).not.toMatch(/data-agent-id="man"[^>]*aria-current/u)
    const locked = list({ snapshot: { ...snapshot, device: { ...snapshot.device, dataScope: 'work' } }, external })
    expect(locked).not.toContain('编辑组')
  })

  it('selects one Agent row, and leaves its history out of the roster', () => {
    const html = list()
    expect(html).toContain('data-people="roster"')
    expect(html).toMatch(/data-agent-id="man"[^>]*aria-current="page"/u)
    expect(html).not.toContain('agent-tree')
    expect(html).not.toContain('上周没看的 PR')
    // The row says its state by icon alone: the word is the header's, written once.
    expect(html).not.toMatch(/>需要你</u)
    expect(html).not.toMatch(ENGINE_WORDS)
    expect(list({ route: { entry: 'agents' } } as never)).not.toContain('aria-current="page"')
  })

  it.each(['code', 'collaboration'] as const)(
    'keeps the Agent row highlighted on both halves of 任务 (%s) and has one 任务 in its row menu',
    async work => {
      const current = { route: { entry: 'agents', myAgent: { id: 'man', tab: 'home', work } } } as const
      const html = list(current)
      expect(html.match(/aria-current="page"/gu)).toHaveLength(1)
      expect(html).toMatch(/data-agent-id="man"[^>]*aria-current="page"/u)
      expect(html).not.toContain('agent-work-links')
      expect(html).toContain('aria-label="更多操作：小满"')
      expect(html).not.toContain('role="menu" aria-label="小满 的操作"')
      const menu = await rowMenu('小满', current)
      expect(menu.match(/data-label="任务"/gu)).toHaveLength(1)
      expect(menu).toContain('data-label="主页"')
      expect(menu).not.toContain('协作')
    },
  )

  it('has the same one 任务 for an Agent on another computer, by the name every version of its page knows', async () => {
    const hostId = 'b'.repeat(52)
    const agents = [{ id: 'agt_far', name: 'Builder', available: true, status: 'idle' as const }]
    const [item] = buildRemoteFeedItems([{ hostId, name: 'Mini', local: false, state: 'online', agents }], [], [], {}, '', undefined)
    const onNavigate = vi.fn()
    // Choosing an item gives the focus back to the button, whose tooltip then opens.
    const layer = HTMLElement.prototype
    const missing = (['showPopover', 'hidePopover'] as const).filter(key => !(key in layer))
    for (const key of missing) Object.defineProperty(layer, key, { configurable: true, value: () => {} })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const mount = document.body.appendChild(document.createElement('div'))
    const root = createRoot(mount)
    try {
      const actions = { onNavigate, onManage: () => {}, onTogglePin: () => {} }
      await act(async () => root.render(createElement(RemoteUnifiedRow, { item: item!, active: false, now: 0, ...actions })))
      expect(mount.querySelector('[role="menu"]')).toBeNull()
      await act(async () => mount.querySelector<HTMLButtonElement>('.unified-im-more')!.click())
      const items = [...mount.querySelectorAll<HTMLElement>('[role="menu"] [data-label]')]
      expect(items.map(entry => entry.dataset.label)).toEqual(['置顶', '主页', '任务', '设置', '管理电脑连接…'])
      await act(async () => items[2]!.click())
      // 任务 there holds both halves; an earlier version opens its tasks, with the tab for the other list beside them.
      expect(onNavigate).toHaveBeenCalledExactlyOnceWith(hostId, { kind: 'agent', agentId: 'agt_far', tab: 'code' })
    } finally {
      await act(async () => root.unmount())
      mount.remove()
      for (const key of missing) Reflect.deleteProperty(layer, key)
      vi.unstubAllGlobals()
    }
  })

  it('offers row settings and deletion for every visible Agent, a kept 通用 too, and none on view-only menus', async () => {
    // 通用 is not built in: the roster draws it only where the Host still has that Agent, as one of them.
    const withGeneral = { ...shell().snapshot, generalAgent: kept() }
    const html = list({ snapshot: withGeneral })
    expect(html).toContain('aria-label="更多操作：通用"')
    expect(html).not.toContain('role="menu" aria-label="通用 的操作"')
    const generalMenu = await rowMenu('通用', { snapshot: withGeneral })
    expect(generalMenu).toContain('data-label="设置"')
    expect(generalMenu).toContain('data-label="删除 Agent"')
    expect(list()).not.toContain('通用')
    expect(await rowMenu('小满', { access: { ...shell().access, scopes: new Set(['view']) } })).not.toContain('data-label="删除 Agent"')
  })

  it('shows a device without the full data scope that Agents are locked, and no people', () => {
    const locked = { ...shell().snapshot, device: { id: 'd1', dataScope: 'conversation' } }
    const html = list({ snapshot: locked } as never)
    expect(html).toContain('这台设备看不到 Agent')
    expect(html).not.toContain('小满')
  })

  describe('devbox in the Agent sidebar', () => {
    const ownHostId = 'a'.repeat(52)
    const hostId = 'b'.repeat(52)
    const agentId = 'agt_123'
    const name = 'devbox 小助手'
    const mirror = agent('mirror', name, { description: '', workComputer: { hostId, agentId } })
    const worker = { id: agentId, name, status: 'idle' as const, available: true, lastReplyAt: at(5), updatedAt: at(9) }
    const devbox: ComputerSummary = { hostId, name: 'devbox', local: false, state: 'online', agents: [worker] }
    const sidebar = (focus?: string, state: Partial<AppSnapshot> = {}, computer = devbox) =>
      shell({
        ownHostId,
        ...(focus ? { computerFocus: focus } : {}),
        preferences: { ...shell().preferences, computerOrder: [] },
        snapshot: { ...shell().snapshot, tasks: [], customAgents: [mirror], agentChats: { mirror: { state: 'empty' } }, ...state },
        desktopComputers: { computers: [{ hostId: ownHostId, name: '本机', local: true, state: 'online' }, computer] },
      })

    const render = (...args: Parameters<typeof sidebar>) => list(sidebar(...args))

    it('does not give an old alias the target’s reply or time, and updates the same rows when the language changes', async () => {
      const state = sidebar(undefined, { customAgents: [{ ...mirror, name: '旧名字' }] })
      const mount = document.body.appendChild(document.createElement('div'))
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
      const root = createRoot(mount)
      const locale = currentLocale()
      try {
        await act(async () => root.render(createElement(AgentsSpaceList, { shell: state })))
        const alias = mount.querySelector('[data-agent-id="mirror"]')!
        const remote = mount.querySelector('[data-remote-agent="agt_123"]')!
        expect(alias.textContent).toContain('在其他电脑上对话')
        expect(alias.querySelector('time')).toBeNull()
        await act(async () => setLocale('en'))
        expect(alias.textContent).toContain('Chat on another computer')
        expect(remote.textContent).toContain('Last reply')
      } finally {
        await act(async () => root.unmount())
        mount.remove()
        vi.unstubAllGlobals()
        setLocale(locale)
      }
    })

    it.each([true, false])(
      'preserves another computer’s pins and their positions during reorder (directory available: %s)',
      async shared => {
        const another = 'c'.repeat(52)
        const first = hostId + ':' + worker.id
        const second = hostId + ':agt_2'
        const hidden = another + ':' + worker.id
        const state = sidebar(hostId, {}, { ...devbox, agents: [worker, { ...worker, id: 'agt_2', name: '第二位' }] })
        const other = { ...devbox, hostId: another, name: '家里' }
        const computers = state.desktopComputers!.computers
        const membership = 'latch.agent-pins-order.other.d1'
        const order = 'latch.agent-pins-order.'
        const keys = [first, hidden, second]
        localStorage.setItem(membership, JSON.stringify(keys))
        localStorage.setItem(order, JSON.stringify(keys.map(key => 'remote:' + key)))
        const mount = document.body.appendChild(document.createElement('div'))
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
        const root = createRoot(mount)
        try {
          const draw = (value: ShellState) => act(async () => root.render(createElement(AgentsSpaceList, { shell: value })))
          await draw({ ...state, desktopComputers: { computers: [...computers, shared ? other : { ...other, agents: [] }] } })
          const button = mount.querySelector<HTMLButtonElement>('.unified-pin-btn')!
          await act(async () => {
            button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }))
          })
          const shown = () => Array.from(mount.querySelectorAll<HTMLElement>('[data-pin-key]'), el => el.dataset.pinKey)
          expect(shown()).toEqual(['remote:' + second, 'remote:' + first])
          await draw({ ...state, computerFocus: undefined, desktopComputers: { computers: [...computers, other] } })
          expect(shown()).toEqual(['remote:' + second, 'remote:' + hidden, 'remote:' + first])
        } finally {
          await act(async () => root.unmount())
          mount.remove()
          vi.unstubAllGlobals()
          localStorage.removeItem(membership)
          localStorage.removeItem(order)
        }
      },
    )

    it('keeps remote bindings out of both local lists even when pinned, renamed, offline or no longer shared', () => {
      const here = agent('local', name, { pinnedAt: at(2) })
      const pinned = { ...mirror, pinnedAt: at(3) }
      for (const computer of [
        devbox,
        { ...devbox, agents: [{ ...worker, name: '新名字' }] },
        { ...devbox, state: 'offline' },
        { ...devbox, agents: [] },
      ] satisfies ComputerSummary[]) {
        const html = render(ownHostId, { customAgents: [here, pinned] }, computer)
        expect(html).toContain('data-agent-id="local"')
        expect(html).toContain('data-pin-key="agent:local"')
        expect(html).not.toContain('data-agent-id="mirror"')
        expect(html).not.toContain('data-pin-key="agent:mirror"')
        expect(html).not.toContain('data-remote-agent=')
      }
      expect(render(ownHostId)).not.toContain(name)
    })

    it('shows the remote reply once under devbox and all computers', () => {
      for (const focus of [hostId, undefined]) {
        const html = render(focus)
        expect(html).not.toContain('data-agent-id="mirror"')
        expect(html.match(/data-remote-agent="agt_123"/gu)).toHaveLength(1)
        expect(html).toContain('上次回复')
        expect(html).not.toContain('还没聊过')
        expect(html).toContain(`dateTime="${at(5)}"`)
      }
      expect(render(hostId, {}, { ...devbox, agents: [{ ...worker, status: 'running' }] })).toContain('运行中')
      const unavailable = render(undefined, {}, { ...devbox, agents: [] })
      expect(unavailable).toContain('在其他电脑上对话')
      expect(unavailable).not.toContain('<time')
    })

    it('keeps actual local chats, read-only history and pending local work reachable', () => {
      const local = render(ownHostId, {
        tasks: [topic('here', mirror.id, 1)],
        agentChats: { mirror: { state: 'ready', sessionId: 'here', lastMessage: { role: 'assistant', at: at(1), preview: '本机历史' } } },
      })
      expect(local).toContain('本机历史')
      expect(local).toContain(`dateTime="${at(1)}"`)
      const history = [
        { sessionId: 'past', fromHarnessId: 'standard', toHarnessId: 'codex', reason: 'harness-changed' as const, retiredAt: at(1) },
      ]
      expect(render(ownHostId, { agentChats: { mirror: { state: 'empty', history } } })).toContain('data-agent-id="mirror"')
      expect(render(ownHostId, { tasks: [topic('wait', mirror.id, 1, { status: 'waiting-approval' })] })).toContain('需要你')
    })
  })

  it('labels a work computer destination while keeping a pending local approval reachable', () => {
    const remote = agent('remote', '云助手', { available: false, workComputer: { hostId: 'a'.repeat(52), agentId: 'agt_123' } })
    const task = topic('wait', 'remote', 5, { status: 'waiting-approval' })
    const state = { ...shell().snapshot, tasks: [task], customAgents: [remote] }
    const html = list({ snapshot: state })
    // The computer is the badge's: named for a screen reader and in the tooltip, never written before the preview.
    expect(html).toMatch(/class="sr-only">绑定的其他电脑</u)
    expect(html).not.toMatch(/class="unified-im-preview"[^>]*>(?:<[^>]*>)*绑定的其他电脑/u)
    expect(html).not.toContain('data-unavailable=')
    expect(html).toContain('需要你')
  })

  it('says what a room waits for on its own row, without a group above the list or a tag', () => {
    const room = (id: string, extra: object) =>
      ({
        id,
        title: `室 ${id}`,
        revision: 1,
        createdAt: at(1),
        updatedAt: at(1),
        memberIds: ['man', 'zhou'],
        memberCount: 2,
        messageCount: 1,
        lastMessage: { at: at(1), authorKind: 'agent', authorAgentId: 'man', preview: '写好了' },
        ...extra,
      }) as unknown as NonNullable<AppSnapshot['agentRooms']>[number]
    const state = {
      ...shell().snapshot,
      catalog: { ...catalog, features: { agentRooms: true } },
      tasks: [...tasks, topic('old', 'man', 1, { archived: true })],
      agentRooms: [
        room('ask', { pinnedAt: at(1), attention: { kind: 'approval', count: 2 } }),
        room('fail', { attention: { kind: 'failed', count: 1 } }),
        room('held', { pausedReason: 'relay-limit' }),
        room('stopped', { attention: { kind: 'limit', count: 1 } }),
        // In the one 「需要你」 list too, so its row has to say it.
        room('asks', { attention: { kind: 'question', count: 2 } }),
        room('legacy', { decision: { id: 'p1', at: at(1), count: 2 } }),
        room('rest', {}),
      ],
    } as AppSnapshot
    const html = list({ snapshot: state })
    const row = (title: string) =>
      html
        .slice(html.indexOf('unified-im-list'))
        .split('<li')
        .find(part => part.includes(title))!
    expect(row('室 ask')).toContain('2 项需要你审批')
    expect(row('室 fail')).toContain('回应失败')
    expect(row('室 held')).toContain('等你继续')
    expect(row('室 stopped')).toContain('等你继续')
    expect(row('室 stopped')).toContain('data-tone="waiting"')
    expect(row('室 asks')).toContain('2 个问题需要你回答')
    expect(row('室 asks')).toContain('data-tone="waiting"')
    expect(row('室 legacy')).not.toContain('data-tone="waiting"')
    expect(row('室 rest')).toContain('写好了')
    expect(row('室 rest')).toMatch(/class="sr-only">聊天室</u)
    // The mark and the dot keep their places while empty.
    expect(row('室 rest')).toContain('<span class="unified-im-mark"></span>')
    expect(html).not.toMatch(/agent-rooms-inbox|>群</u)
    expect(html).toContain('已归档')
  })

  it('counts its dispatched tasks on its row, and what needs the person in them as 「需要你」 does', () => {
    const member = (id: string) =>
      topic(id, 'zhou', 4, {
        agent: undefined,
        teamOf: { teamId: 'team', leadSessionId: 'code' },
        status: 'waiting-approval',
        board: { group: 'attention', reason: 'approval' },
      } as unknown as Partial<TaskSummary>)
    const state = {
      ...snapshot([topic('m1', 'man', 9), topic('code', 'zhou', 5, { agent: undefined } as never), member('a'), member('b')], people),
      device: { id: 'd1', dataScope: 'all', scopes: ['view', 'run'] },
      catalog,
      approvals: [],
      handoffs: [
        {
          id: 'h1',
          sourceSessionId: 'm1',
          targetSessionId: 'code',
          status: 'started',
          agentDispatched: true,
          createdAt: at(3),
          updatedAt: at(3),
        },
      ],
      teams: [
        {
          id: 'team',
          leadSessionId: 'code',
          state: 'running',
          createdAt: at(3),
          updatedAt: at(3),
          members: ['a', 'b'].map(id => ({ itemId: id, name: id, harnessId: 'standard', title: id, sessionId: id, state: 'waiting' })),
        },
      ],
    } as unknown as AppSnapshot
    const label = (extra: Partial<ShellState> = {}) =>
      renderToStaticMarkup(createElement(AgentsSpaceList, { shell: withNeeds(shell({ snapshot: state, ...extra })) })).match(
        /派出的任务（\d+）[^<"]*/u,
      )?.[0]
    // The lead's row stands for both members, and both wait.
    expect(label()).toBe('派出的任务（1），2 项需要你')
    expect(label({ stopping: new Set(['code']) })).toBe('派出的任务（1）')
  })

  it('leaves an idle row of another computer without words, and names its computer once', () => {
    const computer = (state: 'online' | 'offline') =>
      [
        {
          hostId: 'b'.repeat(52),
          name: '客厅电脑',
          local: false,
          state,
          canRun: true,
          agents: [{ id: 'agt_1', name: '巡检', status: 'idle', available: true }],
          rooms: [],
        },
      ] as unknown as Parameters<typeof buildRemoteFeedItems>[0]
    const row = (state: 'online' | 'offline') => {
      const [item] = buildRemoteFeedItems(computer(state), [], [], {}, at(0), undefined)
      return renderToStaticMarkup(
        createElement(RemoteUnifiedRow, {
          item: item!,
          active: false,
          now: Date.UTC(2026, 10, 14, 10, 0),
          onNavigate: () => {},
          onManage: () => {},
          onTogglePin: () => {},
        }),
      )
    }
    expect(row('online')).toMatch(/class="unified-im-preview"[^>]*><\/span>/u)
    expect(row('online')).toMatch(/class="sr-only">客厅电脑</u)
    expect(row('offline')).toMatch(/class="unified-im-preview"[^>]*>离线</u)
  })

  it('points the deleted owner’s row and prefetch at the pending topic even after a later chat settled', () => {
    const wait = topic('wait', 'gone', 1, { status: 'waiting-approval' })
    const running = topic('run', 'gone', 2, { status: 'running' })
    const old = topic('old', 'gone', 3)
    const state = {
      ...shell().snapshot,
      tasks: [old, running, wait],
      customAgents: [],
      agentChats: {
        gone: { state: 'ready', sessionId: old.id, lastMessage: { at: at(3), role: 'assistant', preview: '旧对话的预览' } },
      },
    } as AppSnapshot
    const html = list({ snapshot: state })
    expect(html).toContain('data-prefetch-task-id="wait"')
    expect(html).toContain(wait.title)
    expect(html).not.toContain('旧对话的预览')
    expect(html).not.toContain('aria-label="更多操作：')
    expect(list({ snapshot: { ...state, tasks: [old, running] } })).toContain('data-prefetch-task-id="run"')
    expect(list({ snapshot: { ...state, tasks: [old] } })).not.toContain('data-agent-id="gone"')
  })

  it('lists nothing on first use, when this Host has no Agent at all', () => {
    const none = { ...snapshot([], []), device: { id: 'd1', dataScope: 'all' } }
    const html = list({ snapshot: none, selectedId: null } as never)
    expect(html).not.toContain('还没有自己的 Agent')
    expect(html).not.toContain('通用')
    expect(html).not.toContain('agent-row')
  })

  it('opens 全部对话 from its heading beside the page, also where only a deleted Agent’s conversations are left', async () => {
    const openAgentTopics = vi.fn()
    const mount = document.body.appendChild(document.createElement('div'))
    const root = createRoot(mount)
    const door = () => mount.querySelector<HTMLButtonElement>('.sidebar-group-label > button[aria-label="全部对话"]')
    const draw = (extra: object, page = false) =>
      act(async () => root.render(createElement(AgentsSpaceList, { shell: shell({ openAgentTopics, ...extra }), page })))
    try {
      await draw({})
      expect(door()?.textContent?.trim()).toBe('对话')
      expect(mount.querySelector('section[aria-label="对话"]')).not.toBeNull()
      await act(async () => door()!.click())
      expect(openAgentTopics.mock.calls).toEqual([[]])
      const device = { id: 'd1', dataScope: 'all' }
      await draw({ snapshot: { ...snapshot([topic('old', 'gone', 3)], []), device } })
      expect(door()).not.toBeNull()
      await draw({ snapshot: { ...snapshot([], []), device } })
      expect(door()).toBeNull()
      await draw({}, true)
      expect(door()).toBeNull()
    } finally {
      await act(async () => root.unmount())
      mount.remove()
    }
  })

  it('finds the Agent in view from the open topic or the new topic, and none on the 总览 or under Code’s start screen', () => {
    const base = shell()
    expect(currentAgent(base)).toBe('man')
    expect(currentAgent({ ...base, route: { entry: 'agents', myAgent: { id: 'zhou', topic: 'new' } } })).toBe('zhou')
    expect(currentAgent({ ...base, route: { entry: 'agents' } })).toBeUndefined()
    expect(currentAgent({ ...base, route: { entry: 'agents', myAgent: { id: 'new' } } })).toBeUndefined()
    expect(currentAgent({ ...base, route: { entry: 'sessions', start: true } })).toBeUndefined()
  })
})

describe('总览 in the navigation', () => {
  const calls: string[] = []
  const shell = (space: 'code' | 'agents', route: ShellState['route'], agents = true) => ({
    space,
    route,
    entries: (agents ? ['sessions', 'agents'] : ['sessions']) as ShellState['entries'],
    openMyAgent: () => calls.push('agents'),
  })

  it('leads to the space’s own 总览 in 我的 Agent, and Code has none: 新会话 is its start screen', () => {
    const inTopic = shellOverview(shell('agents', { entry: 'sessions' }))
    expect(inTopic?.active).toBe(false)
    inTopic?.open()
    expect(shellOverview(shell('agents', { entry: 'agents' }))?.active).toBe(true)
    expect(shellOverview(shell('agents', { entry: 'agents', topics: true }))?.active).toBe(false)
    expect(shellOverview(shell('agents', { entry: 'agents', schedules: true }))?.active).toBe(false)
    expect(shellOverview(shell('agents', { entry: 'agents', roomId: 'room-1' }))?.active).toBe(false)
    expect(shellOverview({ ...shell('agents', { entry: 'agents' }), marketplace: true })?.active).toBe(false)
    expect(shellOverview(shell('agents', { entry: 'agents', myAgent: { id: 'new' } }))?.active).toBe(false)
    expect(shellOverview(shell('code', { entry: 'sessions', start: true }))).toBeUndefined()
    expect(shellOverview(shell('agents', { entry: 'sessions' }, false))).toBeUndefined()
    expect(calls).toEqual(['agents'])
  })

  const offered = {
    snapshot: { device: { dataScope: 'all' } },
    entries: ['sessions', 'agents', 'settings'] as ShellState['entries'],
    catalog: { features: { automations: true, teamPresets: true } },
    canBrowseMarketplace: true,
    openMarketplace: () => calls.push('marketplace'),
    openAgentSchedules: () => calls.push('schedules'),
  }

  it('offers 定时任务 and 插件市场 from either list, each only where the Host and the device have it', () => {
    const places = (extra: object, space: 'code' | 'agents' = 'code', route: ShellState['route'] = { entry: 'sessions' }) =>
      shellSidebarLinks({ ...shell(space, route), ...offered, ...extra } as never).places
    const ids = (extra: object) => places(extra).map(place => place.id)
    const current = (extra: object, route: ShellState['route']) =>
      places(extra, 'agents', route)
        .filter(place => place.active)
        .map(place => place.id)
    expect(ids({})).toEqual(['schedules', 'marketplace'])
    expect(places({}, 'agents').map(place => place.id)).toEqual(['schedules', 'marketplace'])
    expect(ids({ canBrowseMarketplace: false })).toEqual(['schedules'])
    expect(ids({ catalog: { features: {} } })).toEqual(['marketplace'])
    expect(ids({ catalog: undefined })).toEqual(['marketplace'])
    expect(ids({ entries: ['sessions'] })).toEqual(['marketplace'])

    const schedules: ShellState['route'] = { entry: 'agents', schedules: true }
    expect(current({}, schedules)).toEqual(['schedules'])
    expect(current({ marketplace: 'open' }, schedules)).toEqual(['marketplace'])
    expect(current({ remoteStageActive: true }, schedules)).toEqual([])
    expect(current({}, { entry: 'agents' })).toEqual([])

    calls.length = 0
    for (const place of places({})) place.open()
    expect(calls).toEqual(['schedules', 'marketplace'])
  })

  it('writes the two pages as rows only where no rail stands beside the list', () => {
    const links = (space: 'code' | 'agents') => shellSidebarLinks({ ...shell(space, { entry: 'agents' }), ...offered } as never)
    const rows = (space: 'code' | 'agents', extra: object = {}) => {
      const view = document.createElement('div')
      view.innerHTML = renderToStaticMarkup(createElement(SidebarTools, { links: links(space), hasSpaces: true, primary: null, ...extra }))
      return [...view.querySelectorAll('button')].map(row => row.textContent)
    }
    expect(rows('code')).toEqual(['定时任务', '插件市场'])
    expect(rows('agents')).toEqual(['总览', '定时任务', '插件市场'])
    // The desktop rail and the tablet's hold both pages.
    for (const beside of [{ railList: true }, { drawer: true }]) {
      expect(rows('code', beside)).toEqual([])
      expect(rows('agents', beside)).toEqual(['总览'])
    }
  })
})

describe('the topic header', () => {
  const device = { id: 'd1', dataScope: 'all', scopes: ['view', 'run'] }
  const frame = (extra: Partial<ShellState> = {}, agents = [agent('man', '小满')]) => {
    const tasks = [topic('m1', 'man', 9, { title: '今天的晨报', status: 'running', live: live('command') })]
    const shell = {
      snapshot: { ...snapshot(tasks, agents), device, automations: [] },
      catalog: undefined,
      connection: 'connected',
      phone: false,
      drawerMode: false,
      sidebarCollapsed: false,
      access: { scopes: new Set(['view', 'run']) },
      current: null,
      profileShown: null,
      selectedId: 'm1',
      owner: true,
      ...extra,
    } as unknown as ShellState
    return renderToStaticMarkup(createElement(TopicFrame, { shell: withNeeds(shell), owner: 'man', current: 'm1', title: '今天的晨报' }))
  }

  // The header's own state word.
  const said = (html: string) => html.match(/class="ui-status-word agent-activity"[^>]*>(?:<[^>]*>)*在跑命令/gu) ?? []

  it('the role line, one state word and one identity entry', () => {
    const html = frame()
    expect(html).toContain('小满做的事')
    expect(said(html)).toHaveLength(1)
    expect(html).toContain('aria-label="小满 的资料"')
    expect(html).toContain('agent-frame-profile-action')
    expect(frame({ access: { scopes: new Set(['run']) } } as never)).not.toContain('agent-frame-profile-action')
    expect(html).not.toContain('aria-label="话题"')
    expect(html).not.toMatch(/standard|Harness|模型/u)
  })

  it('keeps the quiet facts in the profile, and says on the way in that they are there', () => {
    const wake = { source: 'github', kind: 'ci', repo: 'example/docs', url: 'https://github.com/example/docs/actions' } as const
    const chat = topic('m1', 'man', 9, { wake })
    const smart = [agent('man', '小满', { canDispatchCode: true })]
    const daily = { id: 'daily', customAgentId: 'man', enabled: true, schedule: { kind: 'daily', time: '09:30' } }
    const quiet = {
      snapshot: { ...snapshot([chat], smart), device, automations: [daily] },
      catalog: {
        features: { automations: true, agentMentions: true },
        harnesses: [{ id: 'standard', skills: true, status: 'ready', modes: ['agent'] }],
      },
      current: { summary: chat, messages: [] },
    }
    const html = frame(quiet as never)
    const hint = html.match(/<span class="agent-frame-about">([^<]*)<\/span>/u)?.[1]
    expect(hint).toContain('由 GitHub 事件开始 · example/docs CI')
    // Its schedules are what a person set: the header repeats neither them nor their number.
    expect(html).not.toMatch(/09:30|定时任务/u)
    // At rest the one word says nobody pressed for this. The link and the sources are not in the row.
    expect(html).toMatch(/class="agent-frame-actions"><span class="ui-status-word"[^>]*>由 GitHub 事件开始/u)
    for (const gone of ['agent-wake-chip', '查看本次依据']) expect(html).not.toContain(gone)
    // A phone's second line stays the topic's title.
    expect(frame({ ...quiet, phone: true } as never)).toContain('class="agent-frame-topic">今天的晨报<')
    // Work under way is the word instead: there is only ever one.
    const busy = { ...chat, status: 'running', live: live('command') } as TaskSummary
    const running = frame({
      ...quiet,
      snapshot: { ...quiet.snapshot, ...snapshot([busy], smart) },
      current: { summary: busy, messages: [] },
    } as never)
    expect(said(running)).toHaveLength(1)
    expect(running.match(/class="agent-frame-actions">.*?由 GitHub 事件开始/u)).toBeNull()
  })

  it('says nothing of how far it dispatches, which stands in its settings', () => {
    for (const mode of ['smart', 'defaults'] as const)
      for (const phone of [false, true]) {
        const agents = [agent('man', '小满', { canDispatchCode: true, dispatchPreferences: { mode } })]
        const html = frame({
          snapshot: { ...snapshot([topic('m1', 'man', 9)], agents), device, automations: [] },
          catalog: {
            features: { agentMentions: true },
            harnesses: [{ id: 'standard', skills: true, status: 'ready', modes: ['agent'] }],
          },
          phone,
        } as never)
        expect(html).not.toMatch(/熟活直接做|放手做|不先问你|agent-frame-about/u)
      }
  })

  it('leaves a deleted Agent’s topic its way out, since there is no profile to hold it', () => {
    const wake = { source: 'github', kind: 'ci', repo: 'example/docs', url: 'https://github.com/example/docs/actions' } as const
    const chat = topic('m1', 'man', 9, { wake })
    for (const phone of [false, true]) {
      const html = frame({ snapshot: { ...snapshot([chat], []), device, automations: [] }, current: { summary: chat }, phone } as never, [])
      expect(html).toContain('agent-wake-chip')
      expect(html).toContain('href="https://github.com/example/docs/actions')
    }
  })

  it('says 不可用 with the reason and a way to repair for an Agent whose Harness is missing or too old', () => {
    const old = [agent('man', '小满', { available: false, unavailableReason: 'OpenCode 需要 1.2 或更高版本' })]
    const idle = { snapshot: { ...snapshot([topic('m1', 'man', 9)], old), device, automations: [] } }
    const html = frame(idle as never, old)
    expect(html).toContain('不可用')
    // The Host's reason is the word's tooltip, not an ⓘ beside it.
    expect(html).toMatch(
      /class="ui-hint-label" tabindex="0">不可用<\/span><span[^>]*role="tooltip"[^>]*><span>OpenCode 需要 1.2 或更高版本/u,
    )
    expect(html).toContain('去修复')
    const phone = frame({ ...idle, phone: true } as never, old)
    expect(phone).toContain('aria-label="小满 的资料"')
    expect(phone.indexOf('去修复')).toBeGreaterThan(phone.indexOf('</button>'))
    // A device that cannot change 设置 is told where, without a button it could not use.
    expect(frame({ ...idle, owner: false } as never, old)).not.toContain('去修复')
  })

  it('keeps the topic of a deleted Agent readable under 已删除的 Agent, and lets no new topic start', () => {
    const html = frame({}, [])
    expect(html).toContain('已删除的 Agent')
    expect(html).toContain('data-tone="neutral">已删除')
    expect(said(html)).toHaveLength(0)
    expect(html).not.toContain('agent-frame-profile-action')
    expect(html).not.toContain('新话题')
  })
})

describe('the 总览 while the Host withholds the list of Agents', () => {
  // A device that only looks: the input is not drawn, so the page is the groups alone.
  const home = (
    agents: CustomAgentSummary[] | undefined,
    tasks: TaskSummary[],
    replies: Pick<AppSnapshot, 'sourceReplyAttention' | 'pluginTopics'> = {},
  ) => {
    const shell = {
      snapshot: { ...snapshot(tasks, agents), ...replies, device: { id: 'd1', dataScope: 'all', scopes: ['view'] } },
      catalog: undefined,
      connection: 'offline',
      route: { entry: 'agents' },
      selectedId: null,
      stopping: new Set<string>(),
      statuses: new Map(),
      now: Date.UTC(2026, 10, 14, 10, 0),
      preferences: {},
      access: { scopes: new Set(['view']) },
      submission: { pending: null, sending: false },
      delegation: { sending: false, pending: null },
      lifecycle: {},
      audit: {},
    } as unknown as ShellState
    return renderToStaticMarkup(createElement(AgentsHome, { shell: withNeeds(shell) }))
  }
  const waiting = topic('m1', 'man', 3, { status: 'waiting-approval', live: live('approval') })

  it('keeps one review entry per original topic after deletion without restoring the external inbox', () => {
    const tasks = [topic('source', 'gone', 3), topic('archived', 'gone', 2, { archived: true }), topic('other', 'another', 1)]
    const draft = { id: 'r1', agentId: 'gone', sessionId: 'source', turnRequestId: 't1', revision: 1 }
    const replies = {
      pluginTopics: [{ sessionId: 'source', receivedAt: at(2) }],
      sourceReplyAttention: [
        draft,
        { ...draft, revision: 2 },
        { ...draft, id: 'r2', turnRequestId: 't2' },
        { ...draft, id: 'r3', sessionId: 'archived' },
        { ...draft, id: 'r4', sessionId: 'other' },
      ],
    }
    const html = home([], tasks, replies)
    expect(html).toContain('aria-label="需要你"')
    expect(html.match(/条待审回复/gu)).toHaveLength(1)
    expect(html).toContain('2 条待审回复')
    // Two drafts to review: neither the archived topic's nor one under another Agent's topic is on this page.
    expect(html).toMatch(/<h3>需要你<\/h3>(?:<[^>]*>)*2</u)
    expect(html).toContain('对话 source')
    expect(html).toContain('去对话')
    expect(html).not.toMatch(/已删除的 Agent|agents-external-section|data-empty="agents"/u)
    expect(home(undefined, tasks, replies)).not.toContain('待审回复')
    expect(home([], tasks)).not.toContain('待审回复')
  })

  it('still draws what waits for you, instead of a skeleton', () => {
    const html = home(undefined, [waiting])
    expect(html).toContain('aria-label="需要你"')
    expect(html).toContain('data-work-session="m1"')
    expect(html).not.toContain('agents-home-loading')
    // Nobody is called deleted, and nobody is told they have no Agents, while the list is not known.
    expect(html).not.toContain('已删除')
    expect(html).not.toContain('还没有自己的 Agent')
  })

  it('offers task previews and a single blank creation action when there are no Agents', () => {
    const shell = {
      snapshot: { ...snapshot([], []), device: { id: 'd1', dataScope: 'all', scopes: ['view', 'run'] } },
      catalog: undefined,
      connection: 'connected',
      route: { entry: 'agents' },
      selectedId: null,
      stopping: new Set<string>(),
      statuses: new Map(),
      now: Date.UTC(2026, 10, 14, 10, 0),
      preferences: {},
      access: { scopes: new Set(['view', 'run']) },
      submission: { pending: null, sending: false },
      delegation: { sending: false, pending: null },
      lifecycle: {},
      audit: {},
    } as unknown as ShellState
    const html = renderToStaticMarkup(createElement(AgentsHome, { shell: withNeeds(shell) }))
    expect(html).toContain('data-empty="agents"')
    expect(html).toContain('想先交给 Agent 什么事？')
    expect(html).toContain('data-onboard-template="chief"')
    expect(html.match(/data-onboard-template=/gu)).toHaveLength(5)
    expect(html).toContain('再看 4 个模板')
    expect(html).toContain('梳理一个项目当前最该推进的事')
    // The words for people who come from chat bots are in the page's one fold, shut.
    expect(html.indexOf('data-group="more"')).toBeGreaterThan(html.indexOf('data-empty="agents"'))
    expect(html.indexOf('data-word="trigger"')).toBeGreaterThan(html.indexOf('data-group="more"'))
    expect(html.match(/新建 Agent/gu)).toHaveLength(1)
    // Nothing to address: no input, no starter, and no 通用 made up for it.
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('data-starter')
    expect(html).not.toContain('通用')
  })

  it('shows the skeleton only while there is nothing to draw, and the empty state only once the list is known', () => {
    expect(home(undefined, [])).toContain('agents-home-loading')
    expect(home([], [])).toContain('这台设备可以查看已有的对话。')
    expect(home([], [])).not.toContain('和通用聊聊')
    expect(home([], [])).not.toContain('agents-home-loading')
    // A device that cannot write gets no starters to fill a draft it could not send.
    expect(home([], [])).not.toContain('data-starter')
  })
})

it('lists each Agent once on one line, the first five of a long roster, with drafts and the last chat ahead', () => {
  const entries: OverviewEntry[] = Array.from({ length: 6 }, (_, n) => ({
    id: String(n),
    name: '同事' + n,
    avatar: null,
    chat() {},
    home() {},
  }))
  const render = () => renderToStaticMarkup(createElement(OverviewRoster, { entries, label: '你的 Agent' }))
  const shown = (html: string) => [...html.matchAll(/data-overview-agent="(\d)"/gu)].map(match => match[1])
  const idle = render()
  expect(idle).toContain('全部 Agent · 6')
  expect(idle).toContain('查找 Agent')
  expect(shown(idle)).toEqual(['0', '1', '2', '3', '4'])
  // The line is the chat; its 主页 is one small button, never a second worded one.
  expect(idle.match(/class="agent-overview-chat"/gu)).toHaveLength(5)
  expect(idle.match(/aria-label="主页"/gu)).toHaveLength(5)
  expect(idle).not.toContain('>对话<')
  entries[4]!.recentTime = '昨天'
  entries[4]!.reply = '整理好了'
  entries[4]!.topic = '周报'
  entries[5]!.draft = true
  const html = render()
  expect(shown(html)).toEqual(['5', '4', '0', '1', '2'])
  expect(html).toContain('继续草稿')
  expect(html).toContain('整理好了')
  expect(html).not.toContain('周报')
  // An unsent draft is never folded away, however many there are.
  for (const entry of entries) entry.draft = true
  expect(shown(render())).toHaveLength(6)
  expect(render()).not.toContain('全部 Agent')
})

it('resumes only the latest chat selected by the Host, ignoring newer retired, archived and scheduled work', () => {
  const tasks = [
    topic('mine', 'a', 1),
    topic('gen', 'general', 2),
    topic('old', 'a', 8),
    topic('run', 'a', 9, { automationId: 'schedule' }),
    topic('arch', 'b', 10, { archived: true }),
  ]
  const state = {
    snapshot: {
      ...snapshot(tasks, [agent('a', 'A'), agent('b', 'B')], [], kept()),
      catalog: { features: { singleAgentChat: true } },
      agentChats: {
        a: { state: 'ready', sessionId: 'mine' },
        general: { state: 'ready', sessionId: 'gen' },
        b: { state: 'ready', sessionId: 'arch' },
      },
    },
    stopping: new Set<string>(),
  } as unknown as Pick<ShellState, 'snapshot' | 'stopping'>
  expect(agentsHomeData(state).recent?.id).toBe('gen')
  const active = {
    ...state.snapshot,
    agentChats: {
      a: { state: 'ready', sessionId: 'mine', lastMessage: { role: 'assistant', at: at(7), preview: '刚回复' } },
      general: { state: 'ready', sessionId: 'gen', lastMessage: { role: 'user', at: at(6), preview: '更早的对话' } },
    },
  } satisfies AppSnapshot
  expect(agentsHomeData({ ...state, snapshot: active })).toMatchObject({ recent: { id: 'mine' }, recentAt: at(7) })
  const { generalAgent: _general, ...withoutGeneral } = state.snapshot
  expect(agentsHomeData({ ...state, snapshot: withoutGeneral }).recent?.id).toBe('mine')
  expect(agentsHomeData({ ...state, snapshot: { ...withoutGeneral, customAgents: [] } }).recent).toBeUndefined()
  expect(agentsHomeData({ ...state, snapshot: { ...state.snapshot, agentChats: {} } }).recent).toBeUndefined()
})

describe('the phone root’s 全部对话', () => {
  const shell = (tasks: TaskSummary[], agents: CustomAgentSummary[] = [agent('man', '小满')]) =>
    ({ snapshot: { ...snapshot(tasks, agents), device: { id: 'd1', dataScope: 'all' } }, catalog: undefined }) as unknown as ShellState

  it('is offered only when there is a chat to list, open or archived', () => {
    expect(hasAgentTopics(shell([]))).toBe(false)
    // A Code session is not a chat.
    expect(hasAgentTopics(shell([{ ...topic('code', 'man', 1), agent: undefined }]))).toBe(false)
    expect(hasAgentTopics(shell([topic('m1', 'man', 1)]))).toBe(true)
    expect(hasAgentTopics(shell([topic('gone', 'agt_gone', 1)], []))).toBe(false)
    expect(hasAgentTopics(shell([topic('active', 'agt_gone', 1, { status: 'running' })], []))).toBe(true)
    expect(hasAgentTopics(shell([topic('g1', 'general', 1, { archived: true })]))).toBe(true)
    // The archived chat of an Agent since deleted is still listed.
    expect(hasAgentTopics(shell([topic('gone', 'agt_gone', 1, { archived: true })], []))).toBe(true)
  })
})
