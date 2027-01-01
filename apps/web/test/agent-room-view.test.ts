// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  AgentRoomDetail,
  AgentRoomMessage,
  AgentRoomSummary,
  AppSnapshot,
  CustomAgentSummary,
  TaskSummary,
} from '@latch-code/protocol'
import { AgentRoomView } from '../src/agents/rooms/AgentRoomView.tsx'
import { roomAnswerProgress, sameAnswerProgress } from '../src/agents/rooms/RoomAnswerProgress.tsx'
import { RoomDispatchCard } from '../src/agents/rooms/RoomRichCards.tsx'
import { evictCachedRoom, roomWaitingLines } from '../src/agents/rooms/roomsModel.ts'
import { pageApi } from '../src/core/api.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

const stamp = '2026-12-23T00:00:00.000Z'
const roomId = 'rm_' + 'S'.repeat(22)
const agent = (digit: string, name: string): CustomAgentSummary => ({
  id: `agt_${[8, 4, 4, 4, 12].map(length => digit.repeat(length)).join('-')}`,
  name,
  description: name,
  harnessId: 'standard',
  mode: 'agent',
  revision: 1,
  skillCount: 0,
  memoryCount: 0,
  sessionCount: 0,
  available: true,
  canAutomate: false,
  avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'pine' },
})
const writer = agent('1', '小满')
const reviewer = agent('2', '老周')
const agents = [writer, reviewer]
const members = agents.map(({ id }) => ({ agentId: id, addedAt: stamp }))

const detailOf = (room: Partial<AgentRoomSummary> = {}): AgentRoomDetail =>
  ({
    room: {
      id: roomId,
      title: '发布准备',
      revision: 4,
      memberIds: agents.map(({ id }) => id),
      autoRelay: true,
      relayLimit: 8,
      createdAt: stamp,
      updatedAt: stamp,
      replies: { mode: 'one', agentId: writer.id },
      ...room,
    },
    members,
    messages: [],
    hasMore: false,
  }) as unknown as AgentRoomDetail

async function open(detail: AgentRoomDetail) {
  const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
  layer.showPopover ??= () => {}
  layer.hidePopover ??= () => {}
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  evictCachedRoom(pageApi)
  const patches: Record<string, unknown>[] = []
  const controls: Record<string, unknown>[] = []
  const reads: string[] = []
  let control: () => Promise<Response> = async () => Response.json(current)
  let current = detail
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (!url.includes(`/agent-rooms/${roomId}`)) return Response.json({})
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown> & { replies: AgentRoomSummary['replies'] }
        patches.push(body)
        current = { ...current, room: { ...current.room, revision: current.room.revision + 1, replies: body.replies } } as AgentRoomDetail
      }
      if (url.endsWith('/control')) {
        controls.push(JSON.parse(String(init!.body)))
        return control()
      }
      reads.push(url)
      return Response.json(current)
    }),
  )
  const scopes = ['view', 'run', 'approve:standard', 'approve:elevated']
  const snapshot = {
    instanceId: 'instance',
    hostName: 'studio',
    host: { hostId: 'a'.repeat(52), devMode: true, tls: null },
    device: { id: 'desktop', name: 'studio', status: 'active', scopes, dataScope: 'all' },
    tasks: [],
    approvals: [],
    customAgents: agents,
    agentRooms: [detail.room],
    catalog: { workspaces: [], harnesses: [], providers: [], features: { agentRooms: true } },
  } as unknown as AppSnapshot
  const openMyAgent = vi.fn()
  const setToast = vi.fn()
  const shell = {
    api: pageApi,
    snapshot,
    catalog: snapshot.catalog,
    phone: false,
    coarse: false,
    titleSlot: null,
    connection: 'connected',
    route: { entry: 'agents', roomId },
    access: { local: true, legacy: false, admin: true, scopes: new Set(scopes), device: snapshot.device },
    preferences: { sendKey: 'enter', backdrop: 'off', backdropStyle: 'aurora', computerOrder: [] },
    stopping: new Set<string>(),
    refresh: vi.fn().mockResolvedValue(undefined),
    setToast,
    openMyAgent,
  } as unknown as ShellState
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const onBack = vi.fn()
  const render = (state: ShellState) => act(async () => root.render(createElement(AgentRoomView, { shell: state, roomId, onBack })))
  await render(shell)
  await vi.waitFor(() => expect(container.querySelector('button[aria-label="聊天室设置"]')).not.toBeNull())
  return {
    container,
    patches,
    controls,
    reads,
    openMyAgent,
    setToast,
    onControl: (reply: () => Promise<Response>) => (control = reply),
    /** The Host moved on: a new revision in the snapshot, and the room behind it. */
    update: async (next: Partial<AgentRoomDetail>, room: Partial<AgentRoomSummary> = {}) => {
      current = { ...current, ...next, room: { ...current.room, revision: current.room.revision + 1, ...room } } as AgentRoomDetail
      await render({ ...shell, snapshot: { ...snapshot, agentRooms: [current.room] } } as ShellState)
      await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0))
      await act(async () => {})
    },
    unmount: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(node => (node.getAttribute('aria-label') ?? node.textContent) === name)!
const press = (node: HTMLElement) => act(async () => node.click())
const group = (name: string) => document.querySelector(`[role="radiogroup"][aria-label="${name}"]`)
const checked = (name: string) => group(name)?.querySelector('[aria-checked="true"]')?.textContent

afterEach(() => vi.unstubAllGlobals())

it('sets who answers without an @ from the room settings, naming the member and saying what each choice does', async () => {
  const view = await open(detailOf())
  try {
    expect(view.container.textContent).toContain('小满')
    await press(button('聊天室设置'))
    expect(checked('默认谁回应')).toBe('一位成员')
    expect(checked('默认回应的成员')).toBe('小满')

    await press([...group('默认回应的成员')!.querySelectorAll('button')].at(-1)!)
    await vi.waitFor(() => expect(checked('默认回应的成员')).toBe('老周'))
    await press([...group('默认谁回应')!.querySelectorAll('button')].at(-1)!)
    await vi.waitFor(() => expect(checked('默认谁回应')).toBe('只有被 @ 的'))
    // Only one member can be the default, so the picker leaves with that choice; an unchanged one writes nothing.
    expect(group('默认回应的成员')).toBeNull()
    await press(group('默认谁回应')!.querySelector<HTMLElement>('[aria-checked="true"]')!)
    expect(view.patches).toEqual([
      { baseRevision: 4, requestId: expect.any(String), replies: { mode: 'one', agentId: reviewer.id } },
      { baseRevision: 5, requestId: expect.any(String), replies: { mode: 'mentions' } },
    ])
    expect(view.setToast).not.toHaveBeenCalled()
  } finally {
    await view.unmount()
  }
})

it('hides the setting where the Host has none, and says members do the work themselves with a way to their own chat', async () => {
  const view = await open(detailOf({ replies: undefined }))
  try {
    await press(button('聊天室设置'))
    expect(group('默认谁回应')).toBeNull()
    await press(button('2 位成员'))
    expect(document.body.textContent).toContain('聊天室里成员自己动手，不派活；要派活到它的对话里说')
    await press(button('打开它的对话'))
    expect(view.openMyAgent).toHaveBeenCalledWith({ id: writer.id })
  } finally {
    await view.unmount()
  }
})

it('shows what a member that is still answering takes up next, and an empty room says who will answer', async () => {
  const view = await open(
    detailOf({
      replies: { mode: 'all' },
      waiting: [{ agentId: reviewer.id, messageId: 'rmsg_' + 'w'.repeat(16), fromAgentId: writer.id }],
    }),
  )
  try {
    expect(view.container.querySelector('.agent-room-waiting-note')?.textContent).toBe('老周 忙完后会接 小满 的接力')
    expect(view.container.querySelector('.agent-room-empty')?.textContent).toContain('所有成员同时回应')
  } finally {
    await view.unmount()
  }
})

it('leaves out a waiting line whose member is not known here', () => {
  const nameOf = (id: string) => agents.find(item => item.id === id)?.name
  const messageId = 'rmsg_' + 'w'.repeat(16)
  expect(roomWaitingLines(undefined, nameOf)).toEqual([])
  expect(
    roomWaitingLines(
      [
        { agentId: reviewer.id, messageId },
        { agentId: writer.id, messageId, fromAgentId: 'agt_gone' },
        { agentId: 'agt_gone', messageId },
      ],
      nameOf,
    ),
  ).toEqual(['老周 忙完后会回应你的消息'])
})

const roster = new Map(agents.map(member => [member.id, member]))
const answer = (id: string, responders = [writer.id]): AgentRoomMessage => ({
  id,
  at: stamp,
  author: { kind: 'person', deviceId: 'desktop' },
  text: '按这个方案继续。',
  replyToId: 'question-' + id,
  plan: { mode: 'answer', audience: [...roster.keys()], responders, workspaceId: null },
})
const turn = (
  id: string,
  triggerMessageId: string,
  agentId: string,
  status: NonNullable<AgentRoomMessage['status']>,
): AgentRoomMessage => ({
  id,
  at: stamp,
  triggerMessageId,
  author: { kind: 'agent', agentId, sessionId: 'branch-' + agentId, harnessId: 'standard' },
  text: status === 'completed' ? '核对完了。' : '',
  status,
})

it('tracks retries and handoffs by trigger rather than the latest answer or reused side session', () => {
  const first = answer('first')
  const second = answer('second')
  const original = turn('initial', first.id, writer.id, 'completed')
  const failed = turn('failed', original.id, reviewer.id, 'failed')
  const messages = [first, original, failed, second, turn('other', second.id, writer.id, 'running')]
  const before = roomAnswerProgress(messages, undefined, roster)
  expect(before.get(first.id)).toMatchObject([
    { name: writer.name, messageId: original.id, status: 'completed' },
    { name: reviewer.name, messageId: failed.id, status: 'failed' },
  ])
  const retry = turn('retry', original.id, reviewer.id, 'waiting-approval')
  const after = roomAnswerProgress([...messages, retry], undefined, roster)
  expect(after.get(first.id)).toHaveLength(2)
  expect(after.get(first.id)?.at(-1)).toMatchObject({ messageId: retry.id, status: 'waiting-approval' })
  expect(sameAnswerProgress(before.get(first.id), after.get(first.id))).toBe(false)
  expect(sameAnswerProgress(before.get(second.id), after.get(second.id))).toBe(true)
  const streamed = roomAnswerProgress([...messages, { ...retry, text: '处理到这里', toolCount: 4 }], undefined, roster)
  expect(sameAnswerProgress(after.get(first.id), streamed.get(first.id))).toBe(true)
})

it('shows a queue only while the Host reports it and never infers a run from a send or a decision', () => {
  const first = answer('first')
  const pending = { ...answer('pending'), status: 'unknown' as const }
  const decision = { ...answer('decision'), plan: { ...first.plan!, mode: 'decision' as const, responders: [] } }
  const messages = [first, pending, decision]
  const waiting = [{ agentId: writer.id, messageId: first.id }]
  const progress = roomAnswerProgress(messages, waiting, roster)
  expect([...progress.keys()]).toEqual([first.id])
  expect(progress.get(first.id)).toEqual([{ agentId: writer.id, name: writer.name, status: 'queued' }])
  expect(roomAnswerProgress(messages, undefined, roster).get(first.id)?.[0]?.status).toBe('missing')
  const initial = turn('initial', first.id, writer.id, 'completed')
  const relay = [{ agentId: reviewer.id, messageId: initial.id, fromAgentId: writer.id }]
  expect(roomAnswerProgress([first, initial], relay, roster).get(first.id)?.at(-1)).toMatchObject({ name: reviewer.name, status: 'queued' })
})

it('marks in a card only the turn that waits, and a question as one', () => {
  const card = (writing: 'running' | 'completed', writers: Partial<TaskSummary>, reviewers: Partial<TaskSummary> = { status: 'idle' }) => {
    const messages = [
      turn('a', 'p', writer.id, writing),
      turn('b', 'p', reviewer.id, reviewers.status === 'idle' ? 'completed' : 'running'),
    ]
    const page = document.createElement('div')
    page.innerHTML = renderToStaticMarkup(
      createElement(RoomDispatchCard, {
        roomId,
        rowKey: 'round',
        step: false,
        messages: messages.map((message, index) => ({ message: { ...message, sideSessionId: 'side-' + message.id }, index })),
        agents,
        computers: undefined,
        taskById: new Map([
          ['side-a', writers as TaskSummary],
          ['side-b', reviewers as TaskSummary],
        ]),
        bridge: null,
        canWrite: true,
        onInspectSide: vi.fn(),
        onOpenDiff: vi.fn(),
        onStopAll: vi.fn(),
        onStopMember: vi.fn(),
        onRefreshRoom: vi.fn(),
      }),
    )
    return [...page.querySelectorAll('.agent-room-dispatch-summary, .ui-status-word')].map(node => node.textContent)
  }
  const approval = { status: 'waiting-approval' as const }
  const question = { status: 'waiting-approval' as const, pendingQuestions: 1 }
  expect(card('running', approval)).toEqual(['1 项需要你审批', '需要你审批', '已完成'])
  expect(card('running', question)).toEqual(['1 项需要你回答', '需要你回答', '已完成'])
  expect(card('running', question, approval)).toEqual(['2 项需要你', '需要你回答', '需要你审批'])
  // The same session waits now, in a later turn: this one is over.
  expect(card('completed', approval)).toEqual(['全部完成', '已完成', '已完成'])
})

it('jumps to a parallel placeholder in its card or to the reply once it has a body', async () => {
  const detail = detailOf({ messageCount: 3 })
  const first = answer('first', [writer.id, reviewer.id])
  detail.messages = [
    first,
    { ...turn('busy', first.id, writer.id, 'running'), dispatchGroupId: 'pair' },
    { ...turn('settled', first.id, reviewer.id, 'completed'), dispatchGroupId: 'pair' },
  ]
  const view = await open(detail)
  try {
    const row = view.container.querySelector('.agent-room-msg-person .agent-room-answer-progress')!
    const links = row.querySelectorAll('button')
    expect(links).toHaveLength(2)
    expect(links[0]?.textContent).toContain('小满 正在处理')
    expect(links[1]?.textContent).toContain('老周 已回复')
    for (const [index, id] of ['busy', 'settled'].entries()) {
      const targets = view.container.querySelectorAll('[data-room-message-id="' + id + '"]')
      expect(targets).toHaveLength(1)
      await press(links[index]!)
      expect(document.activeElement).toBe(targets[0])
    }
    expect(view.setToast).not.toHaveBeenCalled()
  } finally {
    await view.unmount()
  }
})

const minute = (value: number) => new Date(Date.parse(stamp) + value * 60_000).toISOString()
const said = (id: string, trigger: string, relayDepth: number, agentId: string, at: number, more: Partial<AgentRoomMessage> = {}) => ({
  ...turn(id, trigger, agentId, 'completed'),
  at: minute(at),
  text: id + ' 的话',
  relayDepth,
  ...more,
})
const rowOf = (view: { container: HTMLElement }, id: string) => view.container.querySelector<HTMLElement>(`[data-room-message-id="${id}"]`)
const foldRow = (view: { container: HTMLElement }) => view.container.querySelector<HTMLButtonElement>('.agent-room-process-fold')
const ask = (id: string, at = 0) =>
  ({ ...answer(id), plan: undefined, replyToId: undefined, at: minute(at) }) as unknown as AgentRoomMessage

it.each([
  ['a short room', 0],
  // One block over the limit while open, below it once folded: windowing must not come and go with a fold.
  ['a room just long enough for windowing', 47],
])('keeps an answer the same node in %s while its round folds, opens and closes', async (_name, before) => {
  const older = Array.from({ length: before }, (_, i) => ask('old' + i, -100 + i))
  // The gap before the answer puts a time over it as long as the steps are in sight.
  const start = [...older, ask('p1'), said('a1', 'p1', 0, writer.id, 1), said('a2', 'a1', 1, writer.id, 2)]
  const last = { ...said('b1', 'a2', 2, reviewer.id, 30), status: 'running' as const, text: '写到一半' }
  const view = await open({ ...detailOf({ messageCount: before + 4 }), messages: [...start, last] })
  try {
    await vi.waitFor(() => expect(rowOf(view, 'b1')).not.toBeNull())
    const node = rowOf(view, 'b1')!
    const parent = node.parentElement
    expect(foldRow(view)?.textContent).toContain('经过 1 步协作 · 小满')
    expect(rowOf(view, 'a2')).not.toBeNull()

    await view.update({ messages: [...start, { ...last, status: 'completed', text: '结论' }] })
    await vi.waitFor(() => expect(foldRow(view)?.textContent).toContain('经过 2 步协作 · 小满'))
    expect(rowOf(view, 'a1')).toBeNull()
    expect(rowOf(view, 'a2')).toBeNull()
    expect(node.previousElementSibling?.className).not.toBe('agent-room-time-divider')
    expect(node.textContent).toContain('结论')

    await press(foldRow(view)!)
    expect(foldRow(view)?.getAttribute('aria-expanded')).toBe('true')
    expect(['a1', 'a2', 'b1'].map(id => rowOf(view, id)?.hasAttribute('data-step'))).toEqual([true, true, false])
    expect(rowOf(view, 'a2')?.getAttribute('data-grouped')).toBe('true')
    expect(node.previousElementSibling?.className).toBe('agent-room-time-divider')
    expect(rowOf(view, 'b1')).toBe(node)

    await press(foldRow(view)!)
    expect(foldRow(view)?.getAttribute('aria-expanded')).toBe('false')
    expect(rowOf(view, 'a1')).toBeNull()
    expect(rowOf(view, 'b1')).toBe(node)
    expect(node.parentElement).toBe(parent)
    expect(Boolean(view.container.querySelector('[data-room-block]'))).toBe(before > 0)
  } finally {
    await view.unmount()
  }
})

it.each([0, 60])('opens the round of a folded message a quote leads to, and focuses the message (%i rows before it)', async before => {
  const messages = [
    ...Array.from({ length: before }, (_, i) => ask('old' + i, -100 + i)),
    ask('p1'),
    said('a1', 'p1', 0, writer.id, 1),
    said('b1', 'a1', 1, reviewer.id, 2),
    { ...ask('p2', 3), replyToId: 'a1' },
  ]
  const view = await open({ ...detailOf({ messageCount: before + 4 }), messages })
  try {
    await vi.waitFor(() => expect(foldRow(view)).not.toBeNull())
    expect(Boolean(view.container.querySelector('[data-room-block]'))).toBe(before > 0)
    expect(rowOf(view, 'a1')).toBeNull()
    await press(rowOf(view, 'p2')!.querySelector<HTMLElement>('.agent-room-quote-inline')!)
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('data-room-message-id')).toBe('a1'))
    expect(foldRow(view)?.getAttribute('aria-expanded')).toBe('true')
    expect(view.setToast).not.toHaveBeenCalled()
  } finally {
    await view.unmount()
  }
})

const stopLine = (id: string, trigger: string, at: number): AgentRoomMessage => ({
  id,
  at: minute(at),
  author: { kind: 'system' },
  letter: 'handoff',
  text: '老周 还没有开始。',
  triggerMessageId: trigger,
})

it('offers to continue only the stop lines the Host lists, sends one request, and re-reads the room after a refusal', async () => {
  const messages = [ask('p1'), said('a1', 'p1', 0, writer.id, 1), stopLine('s1', 'a1', 2), stopLine('s2', 'a1', 3)]
  const view = await open({ ...detailOf({ messageCount: 4, held: ['s2'], pausedReason: 'relay-limit' }), messages })
  try {
    const go = () => [...view.container.querySelectorAll<HTMLButtonElement>('.agent-room-sys-continue')]
    await vi.waitFor(() => expect(go()).toHaveLength(1))
    expect(rowOf(view, 's2')?.contains(go()[0]!)).toBe(true)
    // The list replaces the older banner.
    expect(view.container.textContent).not.toContain('Agent 已连续回应')

    let answerWith!: (reply: Response) => void
    view.onControl(() => new Promise(resolve => (answerWith = resolve)))
    await press(go()[0]!)
    expect(go()[0]!.getAttribute('aria-disabled')).toBe('true')
    await press(go()[0]!)
    expect(view.controls).toEqual([expect.objectContaining({ action: 'resume', messageId: 's2' })])

    const read = view.reads.length
    await act(async () => answerWith(Response.json({ error: 'room-hold-gone', message: '这一步已经继续过了' }, { status: 409 })))
    await vi.waitFor(() =>
      expect(view.setToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error', text: '这一步已经继续过了' })),
    )
    await vi.waitFor(() => expect(view.reads.length).toBeGreaterThan(read))
    expect(go()[0]!.getAttribute('aria-disabled')).toBeNull()

    // The step began: the Host no longer lists the line, and the fold rule hides both.
    await view.update({ messages: [...messages, said('b1', 'a1', 1, reviewer.id, 4)] }, { held: undefined, pausedReason: undefined })
    await vi.waitFor(() => expect(rowOf(view, 'b1')).not.toBeNull())
    expect(go()).toHaveLength(0)
    expect(rowOf(view, 's1')).toBeNull()
    expect(rowOf(view, 's2')).toBeNull()
  } finally {
    await view.unmount()
  }
})

it('takes a changed list of stop lines from the snapshot even when nothing else in the room changed', async () => {
  const messages = [ask('p1'), said('a1', 'p1', 0, writer.id, 1), stopLine('s1', 'a1', 2)]
  const view = await open({ ...detailOf({ messageCount: 3, held: ['s1'] }), messages })
  try {
    await vi.waitFor(() => expect(view.container.querySelector('.agent-room-sys-continue')).not.toBeNull())
    await view.update({}, { revision: 4, held: undefined })
    await vi.waitFor(() => expect(view.container.querySelector('.agent-room-sys-continue')).toBeNull())
    expect(rowOf(view, 's1')).not.toBeNull()
  } finally {
    await view.unmount()
  }
})

it('keeps the older banner for a Host that sends no list', async () => {
  const view = await open({ ...detailOf({ messageCount: 1, pausedReason: 'relay-limit' }), messages: [ask('p1')] })
  try {
    await vi.waitFor(() => expect(view.container.textContent).toContain('Agent 已连续回应 8 轮'))
  } finally {
    await view.unmount()
  }
})

it('says once why a member failed', async () => {
  const failed = { status: 'failed' as const, error: '需要登录认证后才能继续运行。' }
  const messages = [
    ask('p1'),
    said('a1', 'p1', 0, writer.id, 1, { ...failed, text: '（本轮未完成：failed）' }),
    said('b1', 'p1', 0, reviewer.id, 2, { ...failed, text: '（未能启动回应：需要登录认证后才能继续运行。）' }),
    said('b2', 'p1', 1, reviewer.id, 3, { ...failed, text: '查到一半' }),
  ]
  const view = await open({ ...detailOf({ messageCount: 4 }), messages })
  try {
    await vi.waitFor(() => expect(rowOf(view, 'b2')).not.toBeNull())
    const content = (id: string) => rowOf(view, id)!.querySelector('.agent-room-agent-content')!.textContent
    expect(content('a1')).toBe('需要登录认证后才能继续运行。')
    expect(content('b1')).toBe('（未能启动回应：需要登录认证后才能继续运行。）')
    expect(content('b2')).toBe('查到一半需要登录认证后才能继续运行。')
  } finally {
    await view.unmount()
  }
})
