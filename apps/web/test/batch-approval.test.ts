// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Approval, CurrentDevice, TaskSummary } from '@latch-code/protocol'
import { approvalActions } from '../src/core/permissions.ts'
import { collectBatchApprovals } from '../src/agents/batchApproval.ts'
import { BatchApprovalAction } from '../src/agents/BatchApprovalAction.tsx'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

const device = (scopes: CurrentDevice['scopes']): CurrentDevice => ({
  id: 'dev_test',
  name: 'Mac',
  status: 'active',
  listener: 'unix',
  scopes,
  dataScope: 'all',
  fingerprint: 'ABCD-1234',
  createdAt: '2026-01-01T00:00:00Z',
  lastSeenAt: '2026-01-01T00:00:00Z',
  credentialExpiresAt: '2026-02-01T00:00:00Z',
  pairedBy: { method: 'lpc' },
  current: true,
  renewAfter: '2026-01-15T00:00:00Z',
})

const task = (id: string, overrides: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  title: `Session ${id}`,
  status: 'waiting-approval',
  harnessId: 'standard',
  mode: 'agent',
  cwd: '/tmp/work',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...overrides,
})

const approval = (id: string, sessionId: string, overrides: Partial<Approval> = {}): Approval => ({
  id,
  sessionId,
  toolName: 'write_file',
  reason: '写入文件',
  requestedAt: '2026-01-01T00:00:00Z',
  risk: 'R1',
  options: [
    { id: 'reject_once', label: '拒绝', kind: 'reject_once' },
    { id: 'allow_once', label: '允许一次', kind: 'allow_once' },
  ],
  ...overrides,
})

describe('collectBatchApprovals', () => {
  it('collects approvable R1, R2 plugin, and advisory approvals for target tasks', () => {
    const full = device(['view', 'run', 'approve:standard', 'approve:elevated', 'admin'])
    const tasks = [task('t1'), task('t2'), task('t3', { harnessId: 'codex' })]
    const list = collectBatchApprovals({
      tasks,
      approvals: [
        approval('a1', 't1', { risk: 'R1', toolName: 'write_file' }),
        approval('a2', 't2', {
          risk: 'R2',
          riskReason: 'unlisted-tool',
          toolName: 'lark_reply_message',
          plugin: { id: 'lark', name: '飞书 / Lark' },
        }),
        approval('a3', 't3', { risk: 'R2', advisory: true, toolName: 'bash' }),
        approval('a4', 'other-session', { risk: 'R1' }),
      ],
      gateFor: item => approvalActions(item, full),
      statuses: new Map(),
      busy: new Map(),
      agentNameFor: item => (item.id === 't2' ? '研发统筹' : 'CI 值班'),
    })
    expect(list.map(item => [item.approval.id, item.riskKind, item.pluginName, item.agentName])).toEqual([
      ['a1', 'R1', undefined, 'CI 值班'],
      ['a2', 'R2', '飞书 / Lark', '研发统筹'],
      ['a3', 'advisory', undefined, 'CI 值班'],
    ])
  })

  it('excludes approvals lacking device scope, in flight, uncertain, or containing hidden characters', () => {
    const standardOnly = device(['view', 'run', 'approve:standard'])
    const tasks = [task('t1')]
    const list = collectBatchApprovals({
      tasks,
      approvals: [
        approval('ok', 't1', { risk: 'R1' }),
        approval('no-scope', 't1', { risk: 'R2', riskReason: 'unlisted-tool' }),
        approval('busy', 't1', { risk: 'R1' }),
        approval('uncertain', 't1', { risk: 'R1' }),
        approval('hidden', 't1', { risk: 'R1', reason: '正常\u202e反转' }),
      ],
      gateFor: item => approvalActions(item, standardOnly),
      statuses: new Map([['uncertain', { uncertain: { decision: 'allow', optionId: 'allow_once' } }]]),
      busy: new Map([['busy', 'allow_once']]),
    })
    expect(list.map(item => item.approval.id)).toEqual(['ok'])
  })
})

describe('batch approval review', () => {
  const viewer = device(['view', 'run', 'approve:standard', 'approve:elevated'])
  const tasks = [task('first'), task('second'), task('third')]
  const one = approval('a1', 'first')
  const two = approval('a2', 'second')
  const three = approval('a3', 'third')
  function pendingDecision() {
    let resolve!: (result: boolean) => void
    const promise = new Promise<boolean>(done => {
      resolve = done
    })
    return { promise, resolve }
  }
  const decide = vi.fn<ShellState['decideApproval']>()
  let host: HTMLDivElement
  let root: ReturnType<typeof createRoot>
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    decide.mockReset().mockResolvedValue(true)
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  })

  function render(approvals: Approval[], current = viewer, sessions = tasks) {
    const shell = {
      connection: 'connected',
      snapshot: { device: current, instanceId: 'host-instance', approvals },
      gateFor: (item: Approval) => approvalActions(item, current),
      approvalBusy: new Map(),
      statuses: new Map(),
      decideApproval: decide,
      setToast: vi.fn(),
    } as unknown as ShellState
    act(() => root.render(createElement(BatchApprovalAction, { shell, tasks: sessions })))
  }
  const open = () => act(() => host.querySelector<HTMLButtonElement>('.agents-batch-approve')!.click())
  const confirm = () => host.querySelector<HTMLButtonElement>('dialog[open] button[data-variant="primary"]')!
  const rows = () => [...host.querySelectorAll('.batch-approval-item .ui-check-description')].map(node => node.textContent)

  it('keeps the opening order and unchecked choices when a new request arrives before confirmation', async () => {
    render([one, two])
    open()
    act(() => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
    render([three, { ...two }, { ...one }])
    expect(rows()).toEqual(['Session first', 'Session second'])
    expect(host.querySelector('dialog[open]')?.textContent).toContain('新增或变动的请求不在本次确认范围内')
    await act(async () => confirm().click())
    expect(decide.mock.calls).toEqual([[two, 'allow', 'allow_once']])
  })

  it('drops changed previews and turns even if a later snapshot restores the original values', async () => {
    render([one, two, three])
    open()
    render([{ ...one, arguments: 'different destination' }, two, three], viewer, [
      task('first'),
      task('second', { runId: 'next' }),
      task('third'),
    ])
    render([one, two, three])
    expect(rows()).toEqual(['Session third'])
    await act(async () => confirm().click())
    expect(decide.mock.calls).toEqual([[three, 'allow', 'allow_once']])
  })

  it('rechecks unsubmitted requests between decisions and skips changed and removed items', async () => {
    const first = pendingDecision()
    decide.mockReturnValueOnce(first.promise)
    render([one, two, three])
    open()
    act(() => confirm().click())
    expect(decide).toHaveBeenCalledTimes(1)
    render([{ ...two, options: [{ id: 'replacement', label: '允许一次', kind: 'allow_once' }] }, approval('new', 'third')])
    await act(async () => first.resolve(true))
    expect(decide.mock.calls).toEqual([[one, 'allow', 'allow_once']])
  })

  it.each([{ ...viewer, id: 'other-device' }, device(['view', 'approve:standard']), { ...viewer, dataScope: 'work' as const }])(
    'stops the pending queue on a device or permission change and requires a new review %#',
    async changed => {
      const first = pendingDecision()
      decide.mockReturnValueOnce(first.promise)
      render([one, two])
      open()
      act(() => confirm().click())
      render([one, two], changed)
      render([one, two])
      expect(host.querySelector('dialog[open]')).toBeNull()
      await act(async () => first.resolve(true))
      expect(decide.mock.calls).toEqual([[one, 'allow', 'allow_once']])
    },
  )
})
