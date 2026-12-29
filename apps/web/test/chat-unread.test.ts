// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentRoomSummary, AppSnapshot, ComputerSummary, PersonalAgentChat, TaskSummary } from '@latch-code/protocol'
import { readAllMarks, readingChat, unreadChats, useChatUnread } from '../src/agents/chatUnread.ts'
import { rosterRows } from '../src/agents/roster.ts'
import { buildUnifiedChats, countsUnread, type ReadMarks } from '../src/agents/unifiedFeed.ts'
import { spaceIndicator, SpaceMark } from '../src/shell/SpaceNav.tsx'
import { runningWork } from '../src/shell/sidebarActivity.ts'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 28, 9, minute)).toISOString()

const agent = (id: string) => ({
  id,
  name: id,
  description: '',
  harnessId: 'standard',
  mode: 'agent',
  avatar: { kind: 'face', bracket: 'curly', eyes: 'dot', hue: 'pine' },
  revision: 1,
  available: true,
})
const chat = (id: string, minute: number, role: 'user' | 'assistant' = 'assistant'): PersonalAgentChat =>
  ({ state: 'ready', sessionId: `chat-${id}`, lastMessage: { at: at(minute), role, preview: '好了' } }) as PersonalAgentChat
const session = (id: string): TaskSummary => ({
  harnessId: 'standard',
  id: `chat-${id}`,
  title: id,
  status: 'idle',
  updatedAt: at(0),
  agent: { customAgentId: id },
})
const room = (id: string, extra: Partial<AgentRoomSummary> = {}) =>
  ({ id, title: id, memberIds: [], revision: 1, messageCount: 1, createdAt: at(0), updatedAt: at(0), ...extra }) as AgentRoomSummary
const said = (minute: number, authorKind: 'person' | 'agent' | 'system' = 'agent', extra = {}) => ({
  lastMessage: { id: `rmsg_${minute}`, at: at(minute), authorKind, preview: '说完了', ...extra },
})
const mention = (minute: number, extra = {}) => ({ lastMention: { id: `rmsg_${minute}`, at: at(minute), ...extra } })

function world(agents: Record<string, PersonalAgentChat>, rooms: AgentRoomSummary[], extra: Partial<AppSnapshot> = {}): AppSnapshot {
  return {
    host: { hostId: 'h1' },
    device: { id: 'd1', dataScope: 'all', scopes: ['view', 'run'] },
    catalog: { features: { agentRooms: true, customAgents: true } },
    tasks: Object.keys(agents).map(session),
    approvals: [],
    customAgents: Object.keys(agents).map(agent),
    agentChats: agents,
    agentRooms: rooms,
    ...extra,
  } as unknown as AppSnapshot
}
const read = (extra: Partial<ReadMarks> = {}): ReadMarks => ({ baseline: at(10), seen: {}, ...extra })
const count = (snapshot: AppSnapshot, marks = read()) => unreadChats(snapshot, marks).count

describe('the number of unread chats', () => {
  it('counts each Agent and room whose last reply is newer than its mark', () => {
    const snapshot = world({ new: chat('new', 20), old: chat('old', 5), seen: chat('seen', 20) }, [room('r', said(20)), room('q', said(5))])
    expect(count(snapshot, read({ seen: { 'agent:seen': at(20) } }))).toBe(2)
  })

  it('leaves out what the person said last, and a reply another device opened', () => {
    expect(
      count(world({ a: chat('a', 20, 'user') }, [room('r', said(20, 'person')), room('o', said(20, 'agent', { opened: true }))])),
    ).toBe(0)
  })

  it('leaves out a room whose last entry is a system line, unless a mention in it is still unread', () => {
    expect(count(world({}, [room('r', said(20, 'system'))]))).toBe(0)
    expect(count(world({}, [room('r', { ...said(20, 'system'), ...mention(15) })]))).toBe(1)
  })

  it('counts a muted room only while it holds an unread mention', () => {
    const muted = { notifications: 'mute' as const }
    expect(count(world({}, [room('r', { ...said(20), ...muted })]))).toBe(0)
    expect(count(world({}, [room('r', { ...said(20), ...mention(15), ...muted })]))).toBe(1)
    expect(count(world({}, [room('r', { ...said(20), ...mention(15, { opened: true }), ...muted })]))).toBe(0)
    expect(count(world({}, [room('r', { ...said(20), notifications: 'mentions' })]))).toBe(1)
  })

  it('leaves out archived rooms, unlisted Agents and the chat being read', () => {
    const snapshot = world({ a: chat('a', 20) }, [room('gone', { ...said(20), archived: true }), room('r', said(20))])
    expect(count(snapshot)).toBe(2)
    expect(count(snapshot, read({ readingKey: 'agent:a' }))).toBe(1)
    expect(count(snapshot, read({ readingKey: 'room:r' }))).toBe(1)
    expect(count({ ...snapshot, customAgents: [] })).toBe(1)
  })

  it('is nothing where the device or the Host has no such list', () => {
    const snapshot = world({ a: chat('a', 20) }, [room('r', said(20))])
    expect(count({ ...snapshot, device: { ...snapshot.device, dataScope: 'work' } } as AppSnapshot)).toBe(0)
    const { customAgents: _, ...withheld } = snapshot
    expect(count(withheld as AppSnapshot)).toBe(0)
    expect(count({ ...snapshot, catalog: { features: {} } } as unknown as AppSnapshot)).toBe(1)
  })

  it('agrees with the marks the rows draw', () => {
    const snapshot = world({ a: chat('a', 20), b: chat('b', 5), c: chat('c', 20, 'user') }, [
      room('plain', said(20)),
      room('system', said(20, 'system')),
      room('muted', { ...said(20), notifications: 'mute' }),
      room('called', { ...said(20), ...mention(15), notifications: 'mute' }),
    ])
    const marks = read()
    const { feed } = buildUnifiedChats({
      snapshot,
      rows: rosterRows(snapshot),
      rooms: snapshot.agentRooms!,
      frozen: false,
      optimisticPins: {},
      seenMap: marks.seen,
      seenBaseline: marks.baseline!,
    })
    const drawn = unreadChats(snapshot, marks)
    expect(drawn.keys.toSorted()).toEqual(
      feed
        .filter(item => item.unread)
        .map(item => item.key)
        .toSorted(),
    )
    expect(drawn.count).toBe(feed.filter(countsUnread).length)
    expect(drawn.count).toBe(3)
    // Read all at once, every row's mark goes, the muted one's too.
    expect(unreadChats(snapshot, read({ seen: readAllMarks(snapshot, drawn.keys) }))).toEqual({ keys: [], count: 0 })
  })
})

describe('the chat in front', () => {
  it('is a room, or an Agent’s own chat but none of its other topics', () => {
    const snapshot = world({ a: chat('a', 20) }, [])
    const other = { ...session('a'), id: 'older' }
    expect(readingChat(snapshot, null, 'r')).toBe('room:r')
    expect(readingChat(snapshot, 'chat-a', null)).toBe('agent:a')
    expect(readingChat({ ...snapshot, tasks: [...snapshot.tasks, other] }, 'older', null)).toBeUndefined()
    expect(readingChat({ ...snapshot, pluginTopics: [{ sessionId: 'chat-a' }] } as never, 'chat-a', null)).toBeUndefined()
    expect(readingChat(snapshot, null, null)).toBeUndefined()
  })
})

describe('the shell’s read marks', () => {
  let root: Root
  const readAll = { current: () => {} }
  let state: ReturnType<typeof useChatUnread>
  const draw = (snapshot: AppSnapshot, front: { sessionId?: string; roomId?: string; focused?: boolean } = {}) =>
    act(async () => {
      root.render(
        createElement(function Probe() {
          state = useChatUnread({
            snapshot,
            sessionId: front.sessionId ?? null,
            roomId: front.roomId ?? null,
            focused: front.focused ?? true,
            readAll,
          })
          return null
        }),
      )
    })
  const stored = () => JSON.parse(localStorage.getItem('latch.agent-im-seen.h1')!) as { seen: Record<string, string> }

  beforeEach(() => {
    localStorage.setItem('latch.agent-im-seen.h1', JSON.stringify({ baseline: at(10), seen: {} }))
    root = createRoot(document.createElement('div'))
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    localStorage.clear()
  })

  it('moves only for the chat in front while the app is focused, and keeps the mark after it is left', async () => {
    const snapshot = world({ a: chat('a', 20) }, [room('r', said(20))])
    await draw(snapshot, { sessionId: 'chat-a', focused: false })
    expect(state.count).toBe(2)
    expect(stored().seen).toEqual({})
    await draw(snapshot, { sessionId: 'chat-a' })
    expect(state.count).toBe(1)
    await draw(snapshot)
    expect(state.count).toBe(1)
    expect(stored().seen).toEqual({ 'agent:a': at(20) })
  })

  it('advances every mark when all is marked read, and counts the next reply again', async () => {
    const snapshot = world({ a: chat('a', 20) }, [room('r', said(21)), room('m', { ...said(22), notifications: 'mute' })])
    await draw(snapshot)
    expect(state.count).toBe(2)
    await act(async () => readAll.current())
    expect(state.count).toBe(0)
    expect(stored().seen).toEqual({ 'agent:a': at(20), 'room:r': at(21), 'room:m': at(22) })
    await draw({ ...snapshot, agentChats: { a: chat('a', 30) } })
    expect(state.count).toBe(1)
  })
})

describe('running work in the sidebar', () => {
  const local = { connected: true, ownHostId: 'here', agents: true, stopping: new Set<string>() }
  const live: TaskSummary = { id: 'job', title: 'Build', updatedAt: at(0), harnessId: 'standard', status: 'running' }
  const speaker = { agentId: 'a', sessionId: 'speaker', messageId: 'rmsg_1', startedAt: at(2) }

  it('counts a pinned session once and a room once, without its speakers, reviews or pending requests', () => {
    const snapshot = world(
      { a: chat('a', 1) },
      [
        room('talk', { activeSpeakers: [speaker, { ...speaker, agentId: 'b', sessionId: 'second' }] }),
        room('paused', { activeSpeaker: speaker, pausedReason: 'relay-limit' }),
        room('old', { activeSpeaker: speaker, archived: true }),
      ],
      {
        tasks: [
          { ...live, pinned: true },
          { ...session('a'), title: 'Review builds', status: 'running' },
          { ...live, id: 'speaker', roomOf: { roomId: 'talk', agentId: 'a' } },
          { ...live, id: 'review', reviewOf: { reviewId: 'r', sourceSessionId: live.id } },
          { ...live, id: 'coordinator', projectCoordinatorOf: { projectId: 'p', agentId: 'a', milestone: 1 } },
          { ...live, id: 'old', archived: true },
          { ...live, id: 'question', pendingQuestions: 1 },
          { ...live, id: 'wait', status: 'waiting-approval' },
          { ...live, id: 'approval' },
          { ...live, id: 'done', status: 'idle' },
        ],
        approvals: [{ id: 'a', sessionId: 'approval', toolName: 'test', reason: 'test', requestedAt: at(1) }],
      },
    )
    const { code, agents } = runningWork(snapshot, local)
    expect(code.map(item => item.id)).toEqual(['job'])
    expect(agents.map(item => item.id)).toEqual(['chat-a', 'talk'])
    expect(agents[0]).toMatchObject({ title: 'a', topic: 'Review builds' })
    expect(runningWork(snapshot, { ...local, agents: false }).agents).toEqual([])
    expect(runningWork(snapshot, { ...local, connected: false })).toEqual({ code: [], agents: [] })
  })

  it('keeps a turn marked stopping only until the Host settles it', () => {
    const stopping = new Set([live.id])
    const view = (task: TaskSummary) => runningWork(world({}, [], { tasks: [task] }), { ...local, stopping }).code
    expect(view({ ...live, status: 'waiting-approval' })).toMatchObject([{ id: 'job', stopping: true }])
    expect(view({ ...live, status: 'cancelled' })).toEqual([])
  })

  it('respects computer selection and ignores stale copies and the mixed remote running total', () => {
    const snapshot = world({}, [], { tasks: [live] })
    const remote: ComputerSummary = {
      hostId: 'away',
      local: false,
      name: 'mini',
      state: 'online',
      running: 9,
      sessions: [{ taskId: 'job', status: 'running', title: 'Other job', updatedAt: at(1) }],
      agents: [{ id: 'a', name: 'Scout', status: 'running', available: true }],
      rooms: [{ id: 'room', title: 'Review', status: 'running', updatedAt: at(1) }],
    }
    const computers: ComputerSummary[] = [
      remote,
      { ...remote, local: true, hostId: 'here' },
      { ...remote, hostId: 'gone', state: 'offline' },
    ]
    const all = runningWork(snapshot, { ...local, computers })
    expect(all.code.map(item => item.remote?.hostId)).toEqual([undefined, 'away'])
    expect(all.agents.map(item => item.kind)).toEqual(['agent', 'room'])
    expect(runningWork(snapshot, { ...local, computers, focus: 'away' }).code).toMatchObject([{ title: 'Other job' }])
    expect(runningWork(snapshot, { ...local, computers, focus: 'here' }).agents).toEqual([])
    expect(runningWork(snapshot, { ...local, computers, focus: 'gone' })).toEqual({ code: [], agents: [] })
    expect(runningWork(snapshot, { ...local, computers, connected: false }).code).toMatchObject([{ title: 'Other job' }])
    expect(runningWork(snapshot, { ...local, computers, agents: false }).agents).toEqual([])
  })
})

describe('the mark on the way to a place', () => {
  const quiet = { waiting: false, unread: 0, current: false }

  it('shows running work independently from both the unread count and what needs you', () => {
    expect(spaceIndicator('code', { ...quiet, running: 2, current: true })).toMatchObject({ kind: 'running', words: '2 个运行中' })
    const indicator = spaceIndicator('agents', { ...quiet, waiting: true, unread: 4, running: 1 })!
    expect(indicator.words).toBe('1 个运行中 · 4 个未读 · 我的 Agent 里有对话需要你')
    const html = renderToStaticMarkup(createElement(SpaceMark, { indicator }))
    expect(html).toContain('space-running')
    expect(html).toContain('space-unread')
    expect(html).toContain('data-waits')
    expect(spaceIndicator('code', { ...quiet, running: 1, waiting: true })).toMatchObject({ kind: 'dot', running: true })
  })

  it('is the amber dot from the other place only, as long as nothing is unread', () => {
    expect(spaceIndicator('agents', quiet)).toBeUndefined()
    expect(spaceIndicator('agents', { ...quiet, waiting: true })).toEqual({ kind: 'dot', words: '我的 Agent 里有对话需要你' })
    expect(spaceIndicator('agents', { ...quiet, waiting: true, current: true })).toBeUndefined()
  })

  it('is the number on the Agent list, also while it is shown, and says what waits as well', () => {
    expect(spaceIndicator('agents', { ...quiet, unread: 3, current: true })).toEqual({
      kind: 'count',
      text: '3',
      waits: false,
      words: '3 个未读',
    })
    expect(spaceIndicator('agents', { waiting: true, unread: 99, current: false })).toEqual({
      kind: 'count',
      text: '99',
      waits: true,
      words: '99 个未读 · 我的 Agent 里有对话需要你',
    })
    expect(spaceIndicator('agents', { ...quiet, unread: 100 })).toMatchObject({ text: '99+', words: '100 个未读' })
    expect(spaceIndicator('code', { ...quiet, unread: 3 })).toBeUndefined()
  })

  it('draws the number in ink, or in amber while the place waits', () => {
    const mark = (waiting: boolean) =>
      renderToStaticMarkup(createElement(SpaceMark, { indicator: spaceIndicator('agents', { waiting, unread: 2, current: false })! }))
    expect(mark(false)).toBe('<span class="space-unread" aria-hidden="true">2</span>')
    expect(mark(true)).toBe('<span class="space-unread" data-waits="" aria-hidden="true">2</span>')
  })
})
