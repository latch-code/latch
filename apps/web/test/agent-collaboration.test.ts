// @vitest-environment happy-dom
import { act, createElement, createRef, useImperativeHandle } from 'react'
import { snapshot as collaborationSnapshot } from './collaboration-snapshot.ts'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentMention, AgentRoomDetail, AgentRoomMessage, AgentRoomSummary, AppSnapshot } from '@latch-code/protocol'
import { RecordRoomAnswer } from '../src/agents/collaboration/RecordRoomAnswer.tsx'
import { RoomExchange, type ExchangeOrigin } from '../src/agents/collaboration/RoomExchange.tsx'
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

const question = {
  id: 'q1',
  status: 'completed',
  text: '现在发布吗？',
  at: createdAt,
  asksPerson: true,
  author: { kind: 'agent', agentId: owner, harnessId: 'standard', sessionId: 'room-session' },
} as AgentRoomMessage

/** The dialog in which a person decides to post into a room, over a project whose decisions are recorded. */
function roomDialog() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  unmount = () => {
    act(() => root.unmount())
    host.remove()
  }
  const room = {
    id: 'room1',
    title: '发版评审',
    workspaceId: 'web',
    memberIds: [owner, 'agt_qa'],
    autoRelay: true,
    relayLimit: 2,
    consecutiveBotTurns: 0,
    messageCount: 1,
    revision: 1,
    createdAt,
    updatedAt: createdAt,
  } as AgentRoomSummary
  const agent = (id: string, name: string) => ({ id, name, avatar, description: '', harnessId: 'standard', available: true })
  const catalog = {
    features: { agentRooms: true, roomCollaboration: true, projectLedger: true },
    workspaces: [{ id: 'web', name: '官网', source: 'user', path: '/w/web' }],
    harnesses: [],
  }
  const close = vi.fn()
  const setToast = vi.fn()
  const save = vi.fn(() => true)
  const shell = {
    snapshot: {
      ...collaborationSnapshot([]),
      catalog,
      customAgents: [agent(owner, '统筹'), agent('agt_qa', '验收')],
      agentRooms: [room],
      items: [],
    },
    catalog,
    access: { scopes: new Set(['view', 'run']) },
    connection: 'connected',
    submission: { isTargetBusy: () => false },
    collaborationPending: { release: vi.fn() },
    setToast,
  } as unknown as ShellState
  return { root, shell, room, close, save, setToast }
}

function exchangeDialog(origin: ExchangeOrigin) {
  const { root, shell, room, close, save, setToast } = roomDialog()
  const drafts = { get: () => undefined, save } as unknown as RoomResponseDrafts
  act(() => root.render(createElement(RoomExchange, { shell, room, origin, close, drafts })))
  const dialog = document.querySelector<HTMLElement>('.collab-dialog')!
  const button = (label: string) => [...dialog.querySelectorAll('button')].find(item => item.textContent.trim() === label)
  const write = (text: string) =>
    act(() => {
      const field = [...dialog.querySelectorAll('textarea')].at(-1)!
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
  return { dialog, button, write, close, setToast, save }
}

describe('posting into a chat room', () => {
  it('says who can see it where the person decides to share or to record it with the project', () => {
    const share = exchangeDialog({ kind: 'share', text: '登录页的结论' } as ExchangeOrigin).dialog
    expect(share.textContent).toContain('全室可见')
    expect(share.querySelector('.collab-audience')?.textContent).toBe('谁能看到统筹、验收')
    expect(share.textContent).toContain('只分享这里的文字，不附主对话历史、记忆或原文件。')
    unmount?.()

    const decide = exchangeDialog({ kind: 'decision', question }).dialog
    expect(decide.textContent).toContain('全室可见')
    expect(decide.querySelector('.collab-audience')?.textContent).toBe('谁能看到统筹、验收')
    const record = decide.querySelector('[data-lock]')
    expect(record?.textContent).toContain('同时记入项目决定')
    expect(record?.textContent).toContain('项目成员和统筹可见决定原文。')
  })

  it('keeps the text of a closed answer without a button for it, and drops text that looks like a key', () => {
    const answer = exchangeDialog({ kind: 'decision', question })
    expect(answer.dialog.textContent).not.toContain('暂存')
    answer.write('先等验收')
    act(() => answer.button('取消')!.click())
    expect(answer.save).toHaveBeenLastCalledWith('q1', 'decision', '先等验收')
    expect(answer.close).toHaveBeenCalledOnce()
    expect(answer.setToast).not.toHaveBeenCalled()

    answer.write('sk-' + 'a1B2c3D4'.repeat(6))
    act(() => answer.button('取消')!.click())
    expect(answer.save).toHaveBeenLastCalledWith('q1', 'decision', '')
    expect(answer.setToast).toHaveBeenCalledExactlyOnceWith({ tone: 'error', text: '文字中可能有密钥或登录信息，没有保留。' })
  })
})

async function recordingDialog(recorded = false) {
  const { root, shell, room, close } = roomDialog()
  const answer: AgentRoomMessage = {
    id: 'answer1',
    at: createdAt,
    author: { kind: 'person', deviceId: shell.snapshot.device.id },
    text: '先在小范围验证',
    replyToId: question.id,
    plan: { mode: 'answer', workspaceId: 'web', audience: room.memberIds, responders: [owner] },
  }
  const showProject = vi.fn()
  const catalog = { ...shell.catalog, features: { ...shell.catalog?.features, roomQuestionReplies: true } }
  const item = { id: 'item1', projectId: 'web', title: '灰度验证' }
  const snapshot = {
    ...shell.snapshot,
    catalog,
    projectCoordinators: [{ projectId: 'web', ledgerRevision: 7, milestone: 3 }],
    items: [item, { ...item, id: 'item2', title: '私有', private: true }, { ...item, id: 'item3', title: '已关闭', closedAt: createdAt }],
  }
  const render = async (changes: Partial<typeof snapshot> = {}) => {
    const current = {
      ...shell,
      catalog,
      api: pageApi,
      snapshot: { ...snapshot, ...changes },
      refresh: vi.fn(),
      showProject,
    } as unknown as ShellState
    await act(async () => root.render(createElement(RecordRoomAnswer, { shell: current, room, answer, close })))
  }
  api.mockResolvedValueOnce({
    revision: 7,
    proposals: [],
    excerpts: [],
    decisions: recorded ? [{ id: 'D-01', source: { roomId: room.id, messageId: answer.id } }] : [],
  })
  await render()
  const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === label)!
  const click = async (label: string) => act(async () => button(label).click())
  const select = () =>
    act(() => {
      const field = document.querySelector('select')!
      field.value = item.id
      field.dispatchEvent(new Event('change', { bubbles: true }))
    })
  return { click, button, select, showProject, render, room, close }
}

describe('recording a room reply after sending it', () => {
  it('previews the audience and task, then checks the exact write again on a mismatched receipt', async () => {
    const { click, select, showProject, render } = await recordingDialog()
    expect(document.body.textContent).toContain('项目成员和统筹可见答复原文')
    expect(document.body.textContent).toContain('先在小范围验证')
    expect([...document.querySelectorAll('option')].map(o => o.textContent)).toEqual(['仅项目', '灰度验证'])
    select()
    expect(document.body.textContent).toContain('关联任务将按这项决定核对交付')
    api.mockResolvedValueOnce({ requestId: 'wrong', id: 'D-01', revision: 8 })
    await click('确认记入')
    const body = api.mock.calls[1]![1]!.body as { requestId: string }
    expect(api.mock.calls[1]).toEqual([
      'workspaces/web/decisions',
      {
        method: 'POST',
        body: {
          kind: 'decision',
          requestId: expect.any(String),
          baseRevision: 7,
          milestone: 3,
          roomId: 'room1',
          messageId: 'answer1',
          workItemId: 'item1',
        },
      },
    ])
    expect(document.body.textContent).toContain('结果未知')
    await render({ items: [] })
    expect(document.body.textContent).toContain('灰度验证')
    api.mockResolvedValueOnce({ requestId: body.requestId, id: 'D-01', revision: 8 })
    await click('核对原请求')
    expect(api.mock.calls[2]).toEqual(api.mock.calls[1])
    expect(document.body.textContent).toContain('已记入项目决定')
    await click('在项目中查看')
    expect(showProject).toHaveBeenCalledWith('web', 'decision:D-01')
  })

  it('links to the original record without another write or room turn', async () => {
    const { click, button, showProject } = await recordingDialog(true)
    expect(button('确认记入').getAttribute('aria-disabled')).toBe('true')
    await click('确认记入')
    await click('在项目中查看')
    expect(showProject).toHaveBeenCalledWith('web', 'decision:D-01')
    expect(api).toHaveBeenCalledExactlyOnceWith('workspaces/web/ledger', expect.anything())
  })

  it('blocks a lost task or changed room and clears the preview when the device changes', async () => {
    const { render, select, button, click, room, close } = await recordingDialog()
    select()
    await render({ items: [] })
    expect(button('确认记入').getAttribute('aria-disabled')).toBe('true')
    await click('确认记入')
    expect(document.body.textContent).toContain('这项任务已不可用')
    await render({ agentRooms: [{ ...room, memberIds: [owner] }] })
    expect(button('确认记入').getAttribute('aria-disabled')).toBe('true')
    await click('确认记入')
    expect(document.body.textContent).toContain('请返回聊天室重新核对')
    await render({ device: { ...collaborationSnapshot([]).device, id: 'another' } })
    expect(close).toHaveBeenCalledOnce()
    expect(document.body.textContent).not.toContain('先在小范围验证')
    expect(api).toHaveBeenCalledOnce()
  })
})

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
    act(() => {
      drafts.current!.save('q1', 'answer', 'current edit', true)
    })
    draw(detail)
    expect(drafts.current!.get('q1', 'answer')).toBe('current edit')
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
