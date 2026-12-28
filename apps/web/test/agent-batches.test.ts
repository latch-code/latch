// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentBatch, AgentBatchItem, AppSnapshot } from '@latch-code/protocol'
import { AgentBatches } from '../src/agents/AgentBatches.tsx'
import { batchPlacement, batchProgress, useAgentBatches } from '../src/agents/agentBatches.ts'
import { bindAgentDataAuthority, evictAgentData } from '../src/agents/useAgentData.ts'
import { pageApi } from '../src/core/api.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

const createdAt = '2026-12-01T12:30:00Z'
const item = (id: string, status: AgentBatchItem['status'], overrides: Partial<AgentBatchItem> = {}): AgentBatchItem => ({
  id,
  kind: 'code',
  name: id,
  goal: '检查 ' + id,
  status,
  ...overrides,
})
const batch = (items: AgentBatchItem[]): AgentBatch => ({
  id: 'batch',
  sourceAgentId: 'lead',
  sourceSessionId: 'chat',
  sourceMessageId: 'prompt',
  createdAt,
  revision: 3,
  paused: false,
  stopping: false,
  allowAdditions: false,
  items,
})
let unmount: (() => void) | undefined
afterEach(() => {
  unmount?.()
  sessionStorage.clear()
  vi.restoreAllMocks()
  api.mockReset()
  vi.unstubAllGlobals()
})

function mount(rows: AgentBatch[]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  unmount = () => {
    act(() => root.unmount())
    host.remove()
  }
  const shell = {
    now: Date.parse(createdAt),
    snapshot: { device: { id: 'device' }, tasks: [], approvals: [] },
    agentMentions: { rows: [] },
    agentBatches: { rows, source: 'lead', writable: 'chat', online: true, reload: vi.fn() },
    access: { scopes: new Set(['view', 'run']) },
    delegation: { isBusy: () => false },
  } as unknown as ShellState
  const render = () => act(() => root.render(createElement(AgentBatches, { shell })))
  render()
  const button = (text: string) => [...document.querySelectorAll('button')].filter(control => control.textContent?.includes(text)).at(-1)!
  return { host, render, shell, button }
}

it('collapses completion toasts only for the represented run and keeps decisions and later turns', () => {
  const { shell, render } = mount([batch([item('a', 'returned', { completionEventId: 'rdy:worker:original' })])])
  const dismiss = vi.fn()
  const toast = { sessionId: 'worker', eventId: 'rdy:worker:original', category: 'ready', kind: 'completed' } as const
  Object.assign(shell, { dismissApprovalToast: dismiss, approvalToast: { ...toast, eventId: 'rdy:worker:next' } })
  render()
  Object.assign(shell, { approvalToast: { ...toast, category: 'decision', kind: 'approval' } })
  render()
  expect(dismiss).not.toHaveBeenCalled()
  Object.assign(shell, { approvalToast: toast })
  render()
  expect(dismiss).toHaveBeenCalledExactlyOnceWith('rdy:worker:original')
})

it('groups by the loaded source prompt only, retaining receipts for missing turns, other sessions and unfinished work', () => {
  const row = batch([
    item('peer', 'completed', { kind: 'consult', mentionId: 'mention' }),
    item('code', 'returned', { handoffId: 'returned' }),
    item('busy', 'running', { handoffId: 'latest' }),
  ])
  const turns = [{ key: 'prompt' }]
  expect(batchPlacement([row], 'old', turns).mentions.size).toBe(0)
  expect(batchPlacement([row], 'chat', [{ key: 'later' }]).handoffs.size).toBe(0)
  const placed = batchPlacement([row], 'chat', turns)
  expect(placed.byTurn.get('prompt')).toEqual([row])
  expect([...placed.mentions]).toEqual(['mention'])
  expect([...placed.handoffs]).toEqual(['returned'])
})

it('keeps decisions ahead of 1,000 receipts, renders a page, and counts blocked work separately', () => {
  const row = batch([
    ...Array.from({ length: 1000 }, (_, i) => item('done-' + i, 'returned')),
    item('skipped', 'blocked'),
    item('API', 'running'),
    item('tests', 'waiting', { after: ['API'] }),
    item('review', 'waiting-approval'),
  ])
  expect(batchProgress(row)).toMatchObject({ finished: 1000, issues: 1, attention: 1, waiting: 1, unsettled: 3 })
  const { host, button } = mount([row])
  expect(host.querySelector('.agent-batch-item')?.textContent).toContain('review')
  expect(host.textContent).toContain('等待检查 API')
  expect(host.querySelectorAll('.agent-batch-item')).toHaveLength(6)
  act(() => button('查看更多').click())
  expect(host.querySelectorAll('.agent-batch-item')).toHaveLength(26)
})

it('says a pause once for the batch and keeps each row on its own state', () => {
  const { host } = mount([{ ...batch([item('one', 'queued'), item('two', 'queued')]), paused: true }])
  expect(host.querySelector('.agent-batch-counts')?.textContent).toContain('已暂停派活')
  for (const row of host.querySelectorAll('.agent-batch-item')) {
    expect(row.textContent).toContain('排队中')
    expect(row.textContent).not.toContain('已暂停派活')
  }
})

it('holds the reviewed revision, then replays an unanswered control verbatim after leaving the chat', async () => {
  const post = api.mockRejectedValueOnce(new Error()).mockResolvedValueOnce({ accepted: true })
  const row = batch([item('one', 'queued')])
  const first = mount([row])
  act(() => first.button('暂停派活').click())
  expect(document.body.textContent).toContain('已发出的咨询和任务继续运行')
  row.revision++
  first.render()
  act(() => first.button('暂停派活').click())
  expect(post).not.toHaveBeenCalled()
  act(() => first.button('取消').click())
  act(() => first.button('暂停派活').click())
  await act(async () => first.button('暂停派活').click())
  expect(post).toHaveBeenCalledTimes(1)
  expect(post.mock.calls[0]).toEqual([
    'custom-agents/lead/batches/batch',
    {
      method: 'POST',
      body: {
        action: 'pause',
        revision: 4,
        requestId: expect.any(String),
      },
    },
  ])
  unmount?.()
  const next = mount([{ ...row, revision: 5, paused: true }])
  await act(async () => next.button('重试同一请求').click())
  expect(post.mock.calls[1]).toEqual(post.mock.calls[0])
  expect(next.shell.agentBatches.reload).toHaveBeenCalled()
})

it('discards late reads, suppresses token-driven refreshes and clears private data on loss of scope', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  unmount = () => {
    act(() => root.unmount())
    host.remove()
  }
  const row = batch([item('private', 'running')])
  let complete!: (answer: unknown) => void
  const delayed = new Promise(resolve => {
    complete = resolve
  })
  const get = api.mockReturnValueOnce(delayed).mockResolvedValue({ batches: [row] })
  function Reader({ owner, scope }: { owner: string; scope: string }) {
    const snapshot = {
      catalog: { features: { agentBatches: true, singleAgentChat: true } },
      agentChats: { [owner]: { state: 'ready', sessionId: 'chat' } },
      customAgents: [{ id: owner }],
      device: { id: 'device', status: 'active', scopes: ['view'], dataScope: scope },
      tasks: [{ id: 'chat', status: 'running', runId: 'run', agent: { customAgentId: owner } }],
    } as unknown as AppSnapshot
    const { rows, writable } = useAgentBatches(snapshot, owner, true)
    return rows.map(batch => batch.items[0]?.name).join(',') + (writable ?? '')
  }
  const render = async (owner: string, scope = 'all') => act(async () => root.render(createElement(Reader, { owner, scope })))
  await render('old')
  await render('lead')
  expect(get.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  await act(async () => complete({ batches: [] }))
  await render('lead')
  expect(host.textContent).toBe('private')
  expect(get).toHaveBeenCalledTimes(2)
  await render('lead', 'work')
  expect(host.textContent).toBe('')
  expect(get).toHaveBeenCalledTimes(2)
})

it('renders cached batches on Frame 0 when returning to a visited Agent and evicts them on deletion', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  unmount = () => {
    act(() => root.unmount())
    host.remove()
    bindAgentDataAuthority(null)
  }
  const leadBatch = batch([item('alpha', 'returned')])
  let resolveReturn!: (value: { batches: AgentBatch[] }) => void
  api
    .mockResolvedValueOnce({ batches: [leadBatch] })
    .mockResolvedValueOnce({ batches: [] })
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveReturn = resolve
        }),
    )
    .mockResolvedValueOnce({ batches: [] })
    .mockReturnValueOnce(new Promise(() => {}))
  let latest!: ReturnType<typeof useAgentBatches>
  function Reader({ owner }: { owner: string }) {
    const snapshot = {
      instanceId: 'inst_batch_cache',
      catalog: { features: { agentBatches: true, singleAgentChat: true } },
      agentChats: { lead: { state: 'ready', sessionId: 'chat' }, other: { state: 'ready', sessionId: 'chat-2' } },
      customAgents: [{ id: 'lead' }, { id: 'other' }],
      device: { id: 'dev-batch', status: 'active', scopes: ['view'], dataScope: 'all' },
      tasks: [
        { id: 'chat', status: 'idle', agent: { customAgentId: 'lead' } },
        { id: 'chat-2', status: 'idle', agent: { customAgentId: 'other' } },
      ],
    } as unknown as AppSnapshot
    latest = useAgentBatches(snapshot, owner, true)
    return null
  }
  await act(async () => root.render(createElement(Reader, { owner: 'lead' })))
  expect(latest.loading).toBe(false)
  expect(latest.rows).toEqual([leadBatch])

  // Switch away and come back while revalidation is still pending: Frame 0 shows cached batches without loading flash.
  await act(async () => root.render(createElement(Reader, { owner: 'other' })))
  expect(latest.rows).toEqual([])
  await act(async () => root.render(createElement(Reader, { owner: 'lead' })))
  expect(latest.loading).toBe(false)
  expect(latest.rows).toEqual([leadBatch])
  await act(async () => resolveReturn({ batches: [leadBatch] }))

  // Evicting the deleted Agent clears its cached batches so a subsequent mount starts fresh.
  evictAgentData(api, 'lead')
  await act(async () => root.render(createElement(Reader, { owner: 'other' })))
  await act(async () => root.render(createElement(Reader, { owner: 'lead' })))
  expect(latest.loading).toBe(true)
  expect(latest.rows).toEqual([])
})
