import { describe, expect, it } from 'vitest'
import type { Approval, CurrentDevice, TaskSummary } from '@latch-code/protocol'
import { approvalActions } from '../src/core/permissions.ts'
import { collectBatchApprovals } from '../src/agents/batchApproval.ts'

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
