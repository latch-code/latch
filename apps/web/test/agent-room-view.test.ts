// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentRoomDetail, AgentRoomSummary, AppSnapshot, CustomAgentSummary } from '@latch-code/protocol'
import { AgentRoomView } from '../src/agents/rooms/AgentRoomView.tsx'
import { evictCachedRoom, roomSummaryDraft, roomWaitingLines } from '../src/agents/rooms/roomsModel.ts'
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
  await act(async () => root.render(createElement(AgentRoomView, { shell, roomId, onBack: vi.fn() })))
  await vi.waitFor(() => expect(container.querySelector('button[aria-label="聊天室设置"]')).not.toBeNull())
  return {
    container,
    patches,
    openMyAgent,
    setToast,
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

it('drafts a summary that starts someone: the default member, or the first here that took part', () => {
  const away = { ...writer, workComputer: { hostId: 'b'.repeat(52), agentId: 'agt_away' } } as unknown as CustomAgentSummary
  const both = agents.map(({ id, name }) => ({ id, name }))
  expect(roomSummaryDraft({ mode: 'one', agentId: reviewer.id }, members, agents, both)).toMatch(/^@老周 .*小满、老周/u)
  expect(roomSummaryDraft({ mode: 'mentions' }, members, agents, both)).toMatch(/^@小满 /u)
  expect(roomSummaryDraft({ mode: 'all' }, members, [away, reviewer], both)).toMatch(/^@老周 /u)
  // An older Host sends no rule: its first member.
  expect(roomSummaryDraft(undefined, members, agents, both)).toMatch(/^@小满 /u)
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
