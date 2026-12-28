import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentMention, AppSnapshot, GeneralAgentSummary, HostCatalog, TaskSummary } from '@latch-code/protocol'
import { SessionDrafts } from '../src/core/sessionDrafts.ts'
import { quickChatCompletion, quickDestination, QuickDrafts } from '../src/shell/quickChatRead.ts'
import { AgentMentionHistory } from '../src/agents/AgentMentions.tsx'
import {
  agentTopics,
  newTopicShowing,
  openAgent,
  isPersonalChat,
  ownerName,
  profileSection,
  topicOwner,
  topicWords,
} from '../src/agents/chat.ts'
import { agentActivity, agentSessions, sessionAgent } from '../src/agents/model.ts'
import { delegationRows, spaceOf } from '../src/sessions.ts'
import { submissionRequest } from '../src/core/api.ts'
import { FileSession } from '../src/components/FileChip.tsx'
import { markMounted } from '../src/hooks/useMounted.ts'
import { FillPlace } from '../src/panel/terminal/fills.ts'
import { FileOpenContext } from '../src/preview/fileContext.ts'

const task = (id: string, minute: number, extra: Partial<TaskSummary> = {}): TaskSummary => ({
  harnessId: 'standard',
  id,
  title: `话题 ${id}`,
  status: 'idle',
  updatedAt: new Date(2026, 10, 12, 9, minute).toISOString(),
  ...extra,
})
const mine = (id: string, minute: number, extra: Partial<TaskSummary> = {}) =>
  task(id, minute, { agent: { customAgentId: 'agt_a' }, ...extra })
const general = (id: string, minute: number, extra: Partial<TaskSummary> = {}) => task(id, minute, { generalChat: true, ...extra })

it('owns each quick draft through remount, rejection and uncertain delivery', () => {
  const store = new SessionDrafts()
  const quick = new QuickDrafts(store)
  quick.edit('a', ' first ')
  quick.edit('b', 'other')
  const first = quick.begin('a', undefined)!
  expect(store.peek('quick:a', true)).toBe('')
  expect(quick.read('a')).toEqual({ text: '', sending: true, failure: false })
  expect(quick.begin('a', undefined)).toBeUndefined()
  quick.settle(first, 'accepted')
  expect(quick.read('a').text).toBe('')
  quick.edit('a', ' second ')
  quick.settle(quick.begin('a', 'session:chat')!, 'refused')
  expect(quick.read('a')).toEqual({ text: ' second ', sending: false, failure: true })
  quick.settle(quick.begin('a', 'session:chat')!, 'unknown')
  expect(quick.read('a')).toEqual({ text: '', sending: false, failure: false })
  quick.edit('a', 'same')
  const stale = quick.begin('a', 'session:chat')!
  quick.edit('a', 'same')
  quick.settle(stale, 'accepted')
  expect(quick.read('a').text).toBe('same')
  expect(quick.read('b').text).toBe('other')
})

it('only acknowledges the fully displayed completion for this fixed chat and this run', () => {
  const summary = mine('chat', 1, { runId: 'turn', runOutcome: 'completed' })
  const user = { id: 'q', role: 'user' as const, text: 'Check', turnId: 'turn' }
  const reply = { id: 'a', role: 'assistant' as const, text: 'Ready' }
  const detail = { summary, messages: [user, reply], liveText: '', approvals: [], cursor: 2 }
  const entry = {
    eventId: 'rdy:chat:turn',
    kind: 'completed' as const,
    category: 'ready' as const,
    sessionId: 'chat',
    active: true,
    unread: true,
    at: summary.updatedAt,
  }
  expect(quickChatCompletion(summary, detail, [entry])).toBe(entry)
  expect(
    quickChatCompletion(summary, detail, [
      { ...entry, sessionId: 'other' },
      { ...entry, eventId: 'rdy:chat:earlier' },
      { ...entry, hostId: 'remote' },
      { ...entry, roomId: 'room' },
      { ...entry, category: 'decision', kind: 'approval' },
      { ...entry, category: 'problem', kind: 'failed' },
      { ...entry, teamId: 'team' },
      { ...entry, automationId: 'schedule' },
      { ...entry, itemId: 'task' },
    ]),
  ).toBeUndefined()
  expect(quickChatCompletion({ ...summary, runId: 'next' }, detail, [entry])).toBeUndefined()
  expect(quickChatCompletion(summary, { ...detail, messages: [user, { ...reply, text: 'x'.repeat(2500) }] }, [entry])).toBeUndefined()
  expect(quickChatCompletion(summary, { ...detail, messages: [user, { ...reply, interrupted: true }] }, [entry])).toBeUndefined()
  expect(quickChatCompletion(summary, { ...detail, liveText: 'still running' }, [entry])).toBeUndefined()
})

describe('Agent exchanges in the chat', () => {
  const createdAt = new Date(2026, 10, 12, 9, 0).toISOString()
  const exchange = (extra: Partial<AgentMention> = {}): AgentMention => ({
    id: 'contact-1',
    requestId: 'request-1',
    sourceAgentId: 'agt_a',
    targetAgentId: 'general',
    targetSessionId: 'target-1',
    initiator: 'person',
    text: '帮我看看同步方案',
    createdAt,
    status: 'completed',
    ...extra,
  })
  const target = general('target-1', 0, { runId: 'run-1' })
  const catalogue: HostCatalog = {
    harnesses: [],
    providers: [],
    workspaces: [],
    defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'default' },
    features: { singleAgentChat: true },
  }
  const snapshotWithChat: Parameters<typeof AgentMentionHistory>[0]['snapshot'] = {
    tasks: [target],
    approvals: [],
    catalog: catalogue,
    agentChats: { general: { state: 'ready', sessionId: target.id } },
    // 通用 is named only where the Host kept it and sent it beside the list.
    customAgents: [],
    generalAgent: {
      id: 'general',
      name: '通用',
      avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' },
    } as GeneralAgentSummary,
  }
  const render = (item: AgentMention, expanded = false, snapshot = snapshotWithChat, { canRun = true, online = true } = {}) => {
    const history = createElement(AgentMentionHistory, {
      mentions: {
        source: item.sourceAgentId,
        rows: [item],
        readError: undefined,
        attempt: undefined,
        canRun,
        online,
        reload: () => {},
        expanded: new Set(expanded ? [item.id] : []),
        toggleReply: () => {},
        retry: async () => false,
      },
      snapshot,
      open: () => {},
    })
    const terminal = createElement(FillPlace.Provider, { value: 'source-1' }, history)
    const preview = createElement(FileOpenContext.Provider, { value: () => {} }, terminal)
    return renderToStaticMarkup(createElement(FileSession.Provider, { value: { id: 'source-1', folder: '/work/source' } }, preview))
  }

  it('shows a person’s question once and reads a medium Markdown answer without an expansion', () => {
    const html = render(
      exchange({
        reply: {
          messageId: 'reply-1',
          text: '建议先测三种场景。\n\n1. **离线编辑后重连**\n2. 重复提交\n3. 两台设备同时编辑',
        },
      }),
    )
    expect(html).toContain('message agent-exchange-prompt message-user')
    expect(html.match(/帮我看看同步方案/gu)).toHaveLength(1)
    expect(html).toContain('发给通用')
    expect(html).toContain('assistant-meta-name">通用')
    expect(html).toContain('<strong>离线编辑后重连</strong>')
    expect(html).toContain('两台设备同时编辑')
    expect(html).not.toContain('展开回复')
    expect(html).not.toContain('已完成')
    expect(html).toMatch(/data-open-agent-mention=""[^>]*>继续聊/u)
  })

  it('still opens the recorded conversation when it can only be read', () => {
    const item = exchange({ reply: { messageId: 'reply-1', text: '可以了。' } })
    const previousTopic = { ...snapshotWithChat, agentChats: { general: { state: 'ready' as const, sessionId: 'new-chat' } } }
    const archived = { ...snapshotWithChat, tasks: [{ ...target, archived: true }] }
    const permissionDrift = { ...snapshotWithChat, tasks: [{ ...target, permissionDrift: true as const }] }
    const olderHost = { ...snapshotWithChat, catalog: { ...catalogue, features: {} } }
    for (const html of [
      render(item, false, snapshotWithChat, { canRun: false }),
      render(item, false, snapshotWithChat, { online: false }),
      render(item, false, previousTopic),
      render(item, false, archived),
      render(item, false, permissionDrift),
      render(item, false, olderHost),
    ]) {
      expect(html).toMatch(/data-open-agent-mention=""[^>]*>查看原对话/u)
    }
  })

  it('leaves a long, incomplete reply expandable and links to the recorded full reply', () => {
    const item = exchange({
      initiator: 'agent',
      consultationMode: 'text-only',
      reply: { messageId: 'reply-1', text: `**验收方案**\n\n${'前置步骤。'.repeat(400)}\n\n最后一步`, more: true },
    })
    const collapsed = render(item)
    expect(collapsed).toContain('message agent-exchange-prompt message-assistant')
    expect(collapsed).toContain('仅回复文字')
    expect(collapsed).toContain('<strong>验收方案</strong>')
    expect(collapsed).toContain('aria-expanded="false"')
    expect(collapsed).not.toContain('最后一步')
    expect(collapsed).toMatch(/data-open-agent-mention=""[^>]*>查看完整回复/u)
    const expanded = render(item, true)
    expect(expanded).toContain('aria-expanded="true"')
    expect(expanded).toContain('最后一步')
  })

  it('keeps safe links and code copy without using the source session’s files or terminal', () => {
    const html = render(
      exchange({
        reply: {
          messageId: 'reply-1',
          text: '[网页](https://example.org/sync) 和 [./report.md](./report.md)\n\n```sh\npwd\n```',
        },
      }),
    )
    expect(html).toContain('href="https://example.org/sync"')
    expect(html).toContain('aria-label="./report.md"')
    expect(html).not.toContain('aria-label="预览文件：')
    expect(html).toContain('aria-label="复制代码"')
    expect(html).not.toContain('aria-label="在终端里打开"')
  })

  it('keeps receipt states and opens an approval only if it still belongs to the recorded run', () => {
    const waiting = exchange({ status: 'waiting-approval', approval: { id: 'approval-1', runId: 'run-1' } })
    const approvals = [{ id: 'approval-1', sessionId: target.id, toolName: 'write', reason: '', requestedAt: createdAt }]
    const html = render(waiting, false, { tasks: [target], approvals })
    expect(html).toContain('等待批准')
    expect(html).toMatch(/data-open-agent-mention=""[^>]*>查看待审批操作/u)
    expect(render(waiting, false, { tasks: [{ ...target, runId: 'run-2' }], approvals })).not.toContain('查看待审批操作')

    const failed = render(exchange({ status: 'failed', failure: '无法处理这条请求。' }), false, { tasks: [], approvals: [] })
    expect(failed).toContain('无法处理这条请求。')
    expect(failed).not.toContain('data-open-agent-mention')
    expect(render(exchange({ status: 'unknown', canRetry: true }))).toContain('重试同一请求')
    expect(render(exchange())).toContain('没有收到文字回复。')
  })
})

describe('topics', () => {
  const tasks = [
    mine('a1', 1),
    mine('a2', 5),
    mine('a3', 9, { archived: true }),
    task('c1', 20),
    general('g1', 3),
    general('g2', 2, { archived: true }),
    task('o1', 30, { agent: { customAgentId: 'agt_b' } }),
  ]

  it('names the owner: one of yours, 通用 for a conversation with it, none for Code', () => {
    expect(topicOwner(mine('x', 0))).toBe('agt_a')
    expect(topicOwner(general('x', 0))).toBe('general')
    expect(topicOwner(task('x', 0))).toBeUndefined()
    expect(topicOwner(undefined)).toBeUndefined()
    // A conversation with 通用 is 我的 Agent's, not Code's.
    expect(spaceOf(general('x', 0))).toBe('agents')
    expect(spaceOf(task('x', 0))).toBe('code')
    expect(delegationRows(tasks).rows.map(item => item.id)).toEqual(['o1', 'a2', 'g1', 'a1'])
  })

  it('groups retained history by owner and keeps archived records apart', () => {
    expect(agentTopics(tasks, 'agt_a')).toEqual({ open: [tasks[1], tasks[0]], archived: [tasks[2]] })
    expect(agentSessions(tasks, 'agt_a').map(item => item.id)).toEqual(['a2', 'a1'])
    expect(agentTopics(tasks, 'general').archived.map(item => item.id)).toEqual(['g2'])
    // A schedule run remains reachable through its owner’s history.
    const withRun = [...tasks, mine('r1', 40, { automationId: 'aut_1' })]
    expect(agentTopics(withRun, 'agt_a').open.map(item => item.id)).toEqual(['r1', 'a2', 'a1'])
  })

  it('says what a topic is doing as its helper does', () => {
    expect(topicWords(mine('r', 0, { status: 'running' }), false)).toBe('运行中')
    const live = { runId: 'x', activity: 'command' as const, since: '', lastEventAt: '' }
    expect(topicWords(mine('r', 0, { status: 'running', live }), false)).toBe('在跑命令')
    expect(topicWords(mine('w', 0, { status: 'waiting-approval' }), false)).toBe('等你点头')
    expect(topicWords(mine('f', 0, { status: 'failed' }), false)).toBe('失败')
    expect(topicWords(mine('i', 0), false)).toBeUndefined()
    // Offline nothing live is said.
    expect(topicWords(mine('r', 0, { status: 'running' }), true)).toBeUndefined()
  })

  it('gives a face its state from its own topics, a kept 通用 included, and names 通用 only where the Host kept it', () => {
    const snapshot = { tasks: [general('g', 1, { status: 'running' })], approvals: [] }
    expect(agentActivity(snapshot, { id: 'general', available: true })).toBe('running')
    expect(agentActivity(snapshot, { id: 'agt_a', available: true })).toBe('idle')
    const kept = { id: 'general', name: '通用' } as GeneralAgentSummary
    expect(sessionAgent({ customAgents: [], generalAgent: kept }, general('g', 1))).toEqual({ id: 'general', name: '通用' })
    expect(sessionAgent({ customAgents: [] }, general('g', 1))?.name).toBe('已删除的 Agent')
    expect(sessionAgent({ customAgents: [] }, mine('a', 1))?.name).toBe('已删除的 Agent')
    expect(sessionAgent({ customAgents: undefined }, mine('a', 1))?.name).toBe('Agent')
    expect(ownerName([{ id: 'agt_a', name: '资料助手' }], 'agt_a')).toBe('资料助手')
  })
})

describe('links into 我的 Agent', () => {
  const snapshot: Pick<AppSnapshot, 'catalog' | 'agentChats'> = {
    catalog: { features: { singleAgentChat: true } } as HostCatalog,
    agentChats: {
      agt_a: { state: 'ready', sessionId: 'a1' },
      general: { state: 'ready', sessionId: 'g1' },
      agt_none: { state: 'empty' },
      agt_wait: { state: 'starting' },
    },
  }

  it('opens the authoritative chat even when history moved and ignores a legacy new-topic link', () => {
    expect(openAgent({ id: 'agt_a' }, snapshot)).toEqual({ kind: 'topic', sessionId: 'a1', owner: 'agt_a' })
    expect(openAgent({ id: 'general' }, snapshot)).toEqual({ kind: 'topic', sessionId: 'g1', owner: 'general' })
    expect(openAgent({ id: 'agt_none' }, snapshot)).toEqual({ kind: 'page', target: { id: 'agt_none' } })
    expect(openAgent({ id: 'agt_wait' }, snapshot)).toEqual({ kind: 'page', target: { id: 'agt_wait' } })
    expect(openAgent({ id: 'agt_a', topic: 'new' }, snapshot)).toEqual({ kind: 'topic', sessionId: 'a1', owner: 'agt_a' })
    expect(openAgent({ id: 'agt_a' }, { agentChats: snapshot.agentChats })).toEqual({ kind: 'page', target: { id: 'agt_a' } })
    expect(isPersonalChat(snapshot, mine('a1', 1))).toBe(true)
    expect(isPersonalChat(snapshot, mine('r1', 40, { automationId: 'aut_1' }))).toBe(false)
    expect(openAgent(undefined, snapshot)).toEqual({ kind: 'page' })
    expect(openAgent({ id: 'new' }, snapshot)).toEqual({ kind: 'page', target: { id: 'new' } })
  })

  it('opens the profile at the section an old tab names; the old 委托 tab is the conversation', () => {
    expect(openAgent({ id: 'agt_a', tab: 'memory' }, snapshot)).toEqual({
      kind: 'topic',
      sessionId: 'a1',
      owner: 'agt_a',
      section: 'memory',
    })
    expect(openAgent({ id: 'agt_none', tab: 'schedules' }, snapshot)).toEqual({
      kind: 'page',
      target: { id: 'agt_none' },
      section: 'schedules',
    })
    expect(openAgent({ id: 'agt_a', tab: 'settings' }, snapshot)).toMatchObject({ section: 'settings' })
    expect(openAgent({ id: 'agt_a', tab: 'delegate' }, snapshot)).toEqual({ kind: 'topic', sessionId: 'a1', owner: 'agt_a' })
    expect(profileSection('delegate')).toBeUndefined()
    expect(profileSection(undefined)).toBeUndefined()
  })
})

describe('an answered start', () => {
  it('opens its topic only while that Agent’s new topic is still shown', () => {
    expect(newTopicShowing({ entry: 'agents', myAgent: { id: 'agt_a', topic: 'new' } }, 'agt_a')).toBe(true)
    // Moved to another session, another Agent, the list or 设置 before the answer: stays there.
    expect(newTopicShowing({ entry: 'sessions' }, 'agt_a')).toBe(false)
    expect(newTopicShowing({ entry: 'agents', myAgent: { id: 'agt_b', topic: 'new' } }, 'agt_a')).toBe(false)
    expect(newTopicShowing({ entry: 'agents' }, 'agt_a')).toBe(false)
    expect(newTopicShowing({ entry: 'settings' }, 'agt_a')).toBe(false)
  })
})

describe('a new topic still on screen when the Host answers', () => {
  it('counts as mounted after StrictMode mounts, unmounts and mounts it again', () => {
    const mounted = { current: true }
    // StrictMode in development: effect, cleanup, effect.
    const first = markMounted(mounted)
    first()
    expect(mounted.current).toBe(false)
    const second = markMounted(mounted)
    expect(mounted.current).toBe(true)
    // Leaving for real lets an answer that arrives later stay unopened.
    second()
    expect(mounted.current).toBe(false)
  })
})

it('keeps drafts local across a harness or chat segment change until the new destination is confirmed', () => {
  const quick = new QuickDrafts(new SessionDrafts())
  const old = quickDestination({ harnessId: 'standard' }, { state: 'ready', sessionId: 'one' })
  const next = quickDestination(
    { harnessId: 'codex' },
    {
      state: 'empty',
      history: [
        { sessionId: 'one', fromHarnessId: 'standard', toHarnessId: 'codex', retiredAt: '2026-12-28T12:00:00Z', reason: 'harness-changed' },
      ],
    },
  )
  quick.edit('a', 'draft', old)
  expect(quick.begin('a', undefined, next)).toBeUndefined()
  quick.edit('a', 'edited', next)
  expect(quick.changed('a', next)).toBe(true)
  quick.confirm('a', next)
  const claim = quick.begin('a', undefined, next)!
  expect(claim.text).toBe('edited')
  quick.settle(claim, 'refused')
  expect(quick.begin('a', 'session:one', old)).toBeUndefined()
  expect(quick.read('a').text).toBe('edited')
})
