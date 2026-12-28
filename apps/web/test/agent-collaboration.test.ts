// @vitest-environment happy-dom
import { act, createElement, createRef, useImperativeHandle } from 'react'
import { snapshot as collaborationSnapshot } from './collaboration-snapshot.ts'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentMention, AgentRoomDetail, AppSnapshot } from '@latch-code/protocol'
import { useResponseDrafts, type RoomResponseDrafts } from '../src/agents/collaboration/roomResponseDrafts.ts'
import { AgentCollaboration } from '../src/agents/AgentCollaboration.tsx'
import { useAgentMentions, type AgentMentions } from '../src/agents/AgentMentions.tsx'
import { bindAgentDataAuthority } from '../src/agents/useAgentData.ts'
import { pageApi } from '../src/core/api.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

const createdAt = '2026-12-01T12:30:00Z'
const owner = 'agt_lead'
const avatar = { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' }
const exchange = (id: string, extra: Partial<AgentMention> = {}): AgentMention => ({
  id,
  requestId: `request-${id}`,
  sourceAgentId: owner,
  targetAgentId: 'agt_qa',
  targetSessionId: 'qa-chat',
  initiator: 'person',
  text: `核对 ${id}`,
  status: 'completed',
  createdAt,
  reply: { messageId: `message-${id}`, text: `**已核对 ${id}**` },
  ...extra,
})

let unmount: (() => void) | undefined
afterEach(() => {
  unmount?.()
  vi.restoreAllMocks()
  api.mockReset()
  vi.unstubAllGlobals()
})

function mount(overrides: Partial<AgentMentions> = {}, restoreId?: string, pendingQuestions = 0) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  unmount = () => {
    act(() => root.unmount())
    host.remove()
  }
  const select = vi.fn()
  const send = vi.fn()
  const openMyAgent = vi.fn()
  const openMentionTarget = vi.fn()
  const shell = {
    now: Date.parse(createdAt),
    snapshot: {
      catalog: { features: { singleAgentChat: true }, harnesses: [] },
      customAgents: [
        { id: owner, name: '统筹', avatar },
        { id: 'agt_qa', name: '验收', avatar },
      ],
      agentChats: { [owner]: { state: 'ready', sessionId: 'main' }, agt_qa: { state: 'ready', sessionId: 'qa-chat' } },
      tasks: [
        { id: 'main', agent: { customAgentId: owner }, status: 'idle', pendingQuestions },
        { id: 'qa-chat', agent: { customAgentId: 'agt_qa' }, status: 'idle' },
      ],
      approvals: [],
    },
    delegation: { isBusy: () => false },
    submission: { isTargetBusy: () => false },
    access: { scopes: new Set(['view', 'run']) },
    openMyAgent,
    openMentionTarget,
    agentBatches: { rows: [] },
    agentMentions: {
      source: owner,
      targets: [
        { id: 'agt_qa', name: '验收', avatar, description: '复核测试' },
        { id: 'agt_busy', name: '审阅', avatar, disabled: '正在处理另一轮' },
      ],
      select,
      send,
      online: true,
      canRun: true,
      loaded: true,
      rows: [],
      expanded: new Set(),
      ...overrides,
    },
  } as unknown as ShellState
  act(() => root.render(createElement(AgentCollaboration, { shell, owner, restoreId })))
  const click = (selector: string) => act(() => host.querySelector<HTMLButtonElement>(selector)!.click())
  return { host, click, select, send, openMyAgent, openMentionTarget }
}

describe('Agent collaboration in the workbench', () => {
  it('keeps reply text only for the active viewer, room, exact audience and unresolved question', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    unmount = () => {
      act(() => root.unmount())
      host.remove()
    }
    const first = {
      id: 'q1',
      status: 'completed',
      text: 'Ship?',
      at: createdAt,
      asksPerson: true,
      author: { kind: 'agent', agentId: 'a', harnessId: 'standard', sessionId: 'room-session' },
    } as const
    const detail: AgentRoomDetail = {
      room: {
        id: 'room1',
        title: 'Review',
        workspaceId: 'web',
        memberIds: ['a', 'b'],
        autoRelay: false,
        relayLimit: 2,
        consecutiveBotTurns: 0,
        messageCount: 2,
        revision: 1,
        createdAt,
        updatedAt: createdAt,
        decision: { id: 'q1', at: createdAt, count: 2 },
      },
      members: [],
      messages: [first, { ...first, id: 'q2' }],
    }
    const drafts = createRef<RoomResponseDrafts>()
    function Drafts({ current, device }: { current: AgentRoomDetail | undefined; device: string }) {
      const base = collaborationSnapshot([])
      const snapshot = { ...base, device: { ...base.device, id: device } }
      const value = useResponseDrafts(snapshot, current?.room, current)
      useImperativeHandle(drafts, () => value, [value])
      return null
    }
    function draw(current: AgentRoomDetail | undefined, device = 'owner') {
      act(() => root.render(createElement(Drafts, { current, device })))
    }
    function keep() {
      draw(detail)
      act(() => {
        drafts.current!.save('q1', 'decision', 'hold')
      })
      expect(drafts.current!.get('q1', 'decision')).toBe('hold')
      expect(drafts.current!.get('q2', 'decision')).toBeUndefined()
      expect(drafts.current!.get('q1', 'clarify')).toBeUndefined()
    }
    keep()
    draw({ ...detail, room: { ...detail.room, decision: undefined }, ignoredQuestionIds: ['q1', 'q2'] })
    expect(drafts.current!.save('q1', 'decision', 'replace')).toBe(false)
    draw(detail)
    expect(drafts.current!.get('q1', 'decision')).toBe('hold')
    draw({ ...detail, room: { ...detail.room, memberIds: ['a', 'b', 'observer'] } })
    draw(detail)
    expect(drafts.current!.get('q1', 'decision')).toBeUndefined()
    keep()
    draw(detail, 'another')
    draw(detail)
    expect(drafts.current!.get('q1', 'decision')).toBeUndefined()
    keep()
    draw(undefined)
    draw(detail)
    expect(drafts.current!.get('q1', 'decision')).toBeUndefined()
    keep()
    draw({ ...detail, messages: detail.messages.slice(1) })
    expect(drafts.current!.get('q1', 'decision')).toBeUndefined()
  })
  it('keeps the earliest pending decision visible ahead of the current history page', () => {
    const first = exchange('approval', { status: 'waiting-approval' })
    const { host } = mount({ rows: [first, ...Array.from({ length: 50 }, (_, index) => exchange(String(index)))] })
    expect(host.querySelector('[data-workbench-exchange]')?.getAttribute('data-workbench-exchange')).toBe('approval')
  })

  it('merges older pages by receipt, retains them on refresh and restores a missing exchange directly', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    unmount = () => {
      act(() => root.unmount())
      host.remove()
    }
    const snapshot = {
      customAgents: [{ id: owner }, { id: 'agt_qa' }],
      device: { id: 'viewer', status: 'active', scopes: ['view'], dataScope: 'all' },
      catalog: { features: { agentMentions: true } },
      tasks: [],
    } as unknown as AppSnapshot
    const latest = { mentions: [exchange('latest')], before: 'latest' }
    const get = api
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce({ mentions: [exchange('older'), exchange('latest')] })
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce({ mention: exchange('restore') })
    let current!: AgentMentions
    function Reader({ restore }: { restore?: string }) {
      current = useAgentMentions(snapshot, owner, true, false, restore)
      return null
    }
    await act(async () => root.render(createElement(Reader, {})))
    expect(get.mock.calls[0]?.[0]).toBe('custom-agents/' + owner + '/mentions?limit=50')
    await act(async () => current.loadMore())
    expect(get.mock.calls[1]?.[0]).toBe('custom-agents/' + owner + '/mentions?before=latest&limit=50')
    expect(current.before).toBeUndefined()
    await act(async () => current.reload())
    expect(current.rows.map(item => item.id).toSorted()).toEqual(['latest', 'older'])
    await act(async () => root.render(createElement(Reader, { restore: 'restore' })))
    expect(get.mock.calls.at(-1)?.[0]).toBe('custom-agents/' + owner + '/mentions/restore')
    expect(current.rows.some(item => item.id === 'restore')).toBe(true)
  })

  it('selects an available recipient in the originating chat without sending anything', () => {
    const { host, click, select, openMyAgent, send } = mount()
    expect(host.textContent).toContain('正在处理另一轮')
    click('[data-workbench-contact="agt_busy"]')
    expect(openMyAgent).not.toHaveBeenCalled()
    click('[data-workbench-contact="agt_qa"]')
    expect(select.mock.calls).toEqual([['agt_qa']])
    expect(openMyAgent.mock.calls).toEqual([[{ id: owner }]])
    expect(send).not.toHaveBeenCalled()
  })

  it('keeps the addressee of an existing draft', () => {
    const { host, click, select, openMyAgent } = mount({ targetId: 'agt_busy' })
    click('[data-workbench-contact="agt_qa"]')
    expect(select).not.toHaveBeenCalled()
    expect(openMyAgent).not.toHaveBeenCalled()
    expect(host.textContent).toContain('回到对话')
  })

  it('does not select a recipient behind a question awaiting the person’s answer', () => {
    const { host, click, select, openMyAgent } = mount({}, undefined, 1)
    click('[data-workbench-contact="agt_qa"]')
    expect(select).not.toHaveBeenCalled()
    expect(openMyAgent).not.toHaveBeenCalled()
    expect(host.textContent).toContain('回到对话')
  })

  it('keeps the last receipt without presenting an offline exchange as live', () => {
    const { host } = mount({ online: false, rows: [exchange('running', { status: 'running' })] })
    const row = host.querySelector('[data-workbench-exchange="running"]')
    expect(row?.textContent).toContain('不在线')
    expect(row?.textContent).not.toContain('处理中')
  })

  it('distinguishes an Agent request from a manual one and reopens the exact reply past the first five rows', () => {
    const first = exchange('first', { initiator: 'agent', consultationMode: 'text-only' })
    const rows = [first, ...Array.from({ length: 5 }, (_, index) => exchange(String(index)))]
    const { host, click, openMentionTarget } = mount({ rows, canRun: false }, first.id)
    expect(host.querySelector('[data-workbench-contact]')).toBeNull()
    expect(host.textContent).toContain('统筹联系了验收')
    expect(host.textContent).toContain('你联系了验收')
    expect(host.textContent).toContain('仅回复文字')
    expect(host.querySelector('strong')?.textContent).toBe('已核对 first')
    click('[data-open-agent-mention]')
    expect(openMentionTarget).toHaveBeenCalledWith(first)
    click('[data-workbench-exchange="4"]')
    expect(host.querySelector('strong')?.textContent).toBe('已核对 4')
    expect(host.textContent).not.toContain('已核对 first')
  })

  it('does not expose a previous Agent’s receipt while changing the active chat', () => {
    const { host } = mount({ source: 'agt_other', rows: [exchange('private')] })
    expect(host.childElementCount).toBe(0)
  })

  it('serves cached mentions on Frame 0 when returning to a visited Agent, ignores unrelated peer starts, and clears on scope loss', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    unmount = () => {
      act(() => root.unmount())
      host.remove()
      bindAgentDataAuthority(null)
    }
    const makeSnap = (extra?: Partial<AppSnapshot>): AppSnapshot =>
      ({
        instanceId: 'inst_cache',
        customAgents: [{ id: owner }, { id: 'agt_qa' }, { id: 'agt_idle' }],
        agentChats: { [owner]: { state: 'ready', sessionId: 'main' } },
        device: { id: 'viewer-cache', status: 'active', scopes: ['view'], dataScope: 'all' },
        catalog: { features: { agentMentions: true, singleAgentChat: true } },
        tasks: [],
        ...extra,
      }) as unknown as AppSnapshot
    let holdRevalidate!: (value: { mentions: AgentMention[] }) => void
    const get = api
      .mockResolvedValueOnce({ mentions: [exchange('cached-1')] })
      .mockResolvedValueOnce({ mentions: [] })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            holdRevalidate = resolve
          }),
      )
    let current!: AgentMentions
    function Reader({ snap, target }: { snap: AppSnapshot; target: string }) {
      current = useAgentMentions(snap, target, true, false)
      return null
    }
    const base = makeSnap()
    await act(async () => root.render(createElement(Reader, { snap: base, target: owner })))
    expect(current.rows.map(r => r.id)).toEqual(['cached-1'])
    expect(get).toHaveBeenCalledTimes(1)

    // Starting an unrelated peer Agent's first personal chat must not wipe or refetch this Agent's mentions.
    const peerStarted = makeSnap({
      agentChats: {
        [owner]: { state: 'ready', sessionId: 'main' },
        agt_idle: { state: 'ready', sessionId: 'idle-chat' },
      },
    })
    await act(async () => root.render(createElement(Reader, { snap: peerStarted, target: owner })))
    expect(current.rows.map(r => r.id)).toEqual(['cached-1'])
    expect(get).toHaveBeenCalledTimes(1)

    // Switch away to agt_qa, then return to owner while revalidation is still pending: cached rows draw on Frame 0.
    await act(async () => root.render(createElement(Reader, { snap: peerStarted, target: 'agt_qa' })))
    expect(current.rows).toEqual([])
    await act(async () => root.render(createElement(Reader, { snap: peerStarted, target: owner })))
    expect(current.loaded).toBe(true)
    expect(current.rows.map(r => r.id)).toEqual(['cached-1'])
    await act(async () => holdRevalidate({ mentions: [exchange('cached-1'), exchange('cached-2')] }))
    expect(current.rows.map(r => r.id)).toEqual(['cached-1', 'cached-2'])

    // Dropping private dataScope immediately clears retained mentions and purges the SWR cache.
    const workScope = makeSnap({
      device: { id: 'viewer-cache', status: 'active', scopes: ['view'], dataScope: 'work' } as AppSnapshot['device'],
    })
    await act(async () => root.render(createElement(Reader, { snap: workScope, target: owner })))
    expect(current.rows).toEqual([])
    const callsBeforeRestore = get.mock.calls.length
    api.mockReturnValueOnce(new Promise(() => {}))
    await act(async () => root.render(createElement(Reader, { snap: peerStarted, target: owner })))
    expect(current.rows).toEqual([])
    expect(get.mock.calls.length).toBe(callsBeforeRestore + 1)
  })
})
