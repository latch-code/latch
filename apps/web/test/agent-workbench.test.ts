import { describe, expect, it } from 'vitest'
import { agentSnapshot } from './agentSnapshot.ts'
import { testHarness } from '@latch-code/testkit'
import type {
  Approval,
  AppSnapshot,
  AutomationSummary,
  HandoffSummary,
  MemoryProposal,
  TaskSummary,
  TeamSummary,
} from '@latch-code/protocol'
import { openAgent, newTopicShowing } from '../src/agents/chat.ts'
import { helperRequest } from '../src/agents/HelperCreate.tsx'
import { openingActions } from '../src/agents/opening.ts'
import { agentTemplates, findAgentTemplate, templateBadges } from '../src/agents/templates.ts'
import {
  agentActiveCode,
  agentWork,
  agentWorkbenchData,
  teamDecisions,
  trustedWorkbenchMemories,
  workbenchApprovalTasks,
} from '../src/agents/workbench.ts'
import { delegatedAttention, delegatedPrompt, delegatedSummary, sharedWarning } from '../src/agents/DelegatedAttention.tsx'
import { needsYouIn } from '../src/core/needsYou.ts'
import { needsYouOf } from '../src/needsYouList.ts'
import { approvalActions } from '../src/core/permissions.ts'
import { agentDeliveryWords } from '../src/agents/model.ts'

const task = (id: string, extra: Partial<TaskSummary> = {}): TaskSummary =>
  ({
    id,
    title: id,
    status: 'idle',
    updatedAt: '2026-12-07T10:00:00.000Z',
    harnessId: 'standard',
    ...extra,
  }) as TaskSummary

/** What the window's list holds of one Agent. */
const needsOf = (state: Partial<AppSnapshot>, id: string) => {
  const customAgents = ['agt_1', 'agt_2'].map(agent => ({ id: agent, name: agent })) as unknown as NonNullable<AppSnapshot['customAgents']>
  const device = { dataScope: 'all', scopes: ['view'] } as unknown as AppSnapshot['device']
  return needsYouIn(needsYouOf([], { device, tasks: [], approvals: [], customAgents, ...state } as AppSnapshot), { agent: id })
}

const handoff = (id: string, extra: Partial<HandoffSummary> = {}): HandoffSummary => ({
  id,
  sourceSessionId: 'chat_1',
  status: 'started',
  returnScope: 'summary-and-evidence',
  ...(extra.returnScope === 'none' ? {} : { autoReturn: true }),
  updatedAt: '2026-12-07T10:05:00.000Z',
  ...extra,
})

const schedule = (id: string, extra: Partial<AutomationSummary> = {}): AutomationSummary => ({
  id,
  name: id,
  customAgentId: 'agt_1',
  schedule: { kind: 'weekdays', time: '09:00' },
  enabled: true,
  state: 'ready',
  notify: true,
  revision: 1,
  ...extra,
})

describe('Per-Agent Home workbench projection', () => {
  it('counts one destination per waiting task and separates questions from uncertain or advisory decisions', () => {
    const first = task('approval', { status: 'waiting-approval', pendingQuestions: 1 })
    const question = task('reply', { status: 'waiting-approval', pendingQuestions: 2 })
    const advisory = task('advisory', { status: 'waiting-approval' })
    const failure = task('failure', { status: 'failed' })
    const approval: Approval = {
      id: 'a',
      sessionId: first.id,
      requestedAt: first.updatedAt,
      toolName: 'write_file',
      reason: 'review',
      risk: 'R1',
    }
    const snapshot = {
      device: { dataScope: 'all', scopes: ['view'] },
      approvals: [approval, { ...approval, id: 'b' }, { ...approval, id: 'c', sessionId: advisory.id, advisory: true }],
      tasks: [first, question, advisory, failure],
    } as AppSnapshot
    const shell = { snapshot, connection: 'connected' as const, statuses: new Map() }
    const items = new Map(snapshot.tasks.map(target => [target.id, { owner: 'agent', target }]))
    expect(delegatedSummary(shell, items)).toBe('待审批 1 · 待回答 1 · 待查看 2')
    const statuses = new Map([['b', { sessionId: first.id, uncertain: { decision: 'allow' as const, optionId: undefined } }]])
    expect(delegatedSummary({ ...shell, statuses }, items)).toBe('待回答 1 · 待查看 3')
    expect(delegatedSummary({ ...shell, connection: 'offline' }, items)).toBeUndefined()
    const restricted = { ...snapshot, device: { ...snapshot.device, dataScope: 'work' as const } }
    expect(delegatedSummary({ ...shell, snapshot: restricted }, items)).toBeUndefined()
  })

  it('keeps the request summary tied to the first approval and gives the device restriction before opening it', () => {
    const target = task('pending', { status: 'waiting-approval' })
    const approval: Approval = {
      id: 'first',
      sessionId: target.id,
      requestedAt: target.updatedAt,
      toolName: 'write_file',
      reason: 'review',
      risk: 'R1',
      tool: { toolTitle: '写入文件', locations: ['notes.md'] },
    }
    const snapshot = {
      device: { dataScope: 'all', scopes: ['view'] },
      approvals: [approval, { ...approval, id: 'second', tool: { toolTitle: '另一项' } }],
      tasks: [target],
    } as AppSnapshot
    const shell = {
      snapshot,
      connection: 'connected' as const,
      statuses: new Map(),
      gateFor: (request: Approval) => approvalActions(request, snapshot.device),
    }
    expect(delegatedPrompt(shell, target)).toMatchObject({
      action: '查看原请求',
      label: '待审批',
      text: '写入文件 notes.md',
      more: '另有 1 项审批',
      hint: '这台设备不能允许这一步',
    })
    const disconnected = delegatedPrompt({ ...shell, connection: 'offline' }, target)
    expect(disconnected.text).toBeUndefined()
    expect(disconnected.more).toBeUndefined()
    expect(disconnected.hint).toBeUndefined()
  })

  it('shares only the warning for identical bare high-risk tool names and retains every other signpost', () => {
    const first = task('first', { status: 'waiting-approval', title: '重试超时' })
    const second = task('second', { status: 'waiting-approval', title: '核对签名' })
    const approval: Approval = {
      id: '1',
      sessionId: first.id,
      requestedAt: first.updatedAt,
      toolName: 'example_tool',
      reason: 'review',
      risk: 'R2',
    }
    const rows = (extra: Partial<Approval> = {}, scopes: AppSnapshot['device']['scopes'] = ['view', 'approve:elevated']) => {
      const snapshot = {
        ...agentSnapshot(scopes),
        tasks: [first, second],
        approvals: [approval, { ...approval, id: '2', sessionId: second.id, ...extra }],
      }
      const state = {
        snapshot,
        connection: 'connected' as const,
        statuses: new Map(),
        gateFor: (request: Approval) => approvalActions(request, snapshot.device),
      }
      return snapshot.tasks.map(target => ({ task: { owner: 'a', target }, prompt: delegatedPrompt(state, target) }))
    }
    expect(sharedWarning(rows())).toEqual({ label: '高风险', text: 'example_tool' })
    expect(sharedWarning(rows().slice(0, 1))).toBeUndefined()
    expect(sharedWarning(rows({}, ['view']))).toBeUndefined()
    for (const extra of [
      { toolName: 'other_tool' },
      { plan: 'plan' },
      { risk: 'R1' as const },
      { advisory: true as const },
      { tool: { locations: ['notes.md'] } },
      { tool: { toolTitle: '核对签名' } },
    ])
      expect(sharedWarning(rows(extra))).toBeUndefined()
  })

  it('distinguishes a failed run from one needing outcome verification and a question waiting for a reply', () => {
    const target = task('failure', { status: 'failed', board: { group: 'attention', reason: 'failed' } })
    const approvals: Approval[] = []
    const snapshot = { device: { dataScope: 'all', scopes: ['view'] }, approvals, tasks: [target] } as AppSnapshot
    const shell = {
      snapshot,
      connection: 'connected' as const,
      statuses: new Map(),
      gateFor: (request: Approval) => approvalActions(request, snapshot.device),
    }
    expect(delegatedPrompt(shell, target)).toMatchObject({ label: '执行失败', action: '查看原因', danger: true })
    expect(
      delegatedPrompt(shell, { ...target, runEnd: { reason: 'host-stopped', at: target.updatedAt, unknownResultCount: 1 } }),
    ).toMatchObject({ label: '结果未知', action: '核对结果' })
    expect(delegatedPrompt(shell, task('reply', { status: 'waiting-approval', pendingQuestions: 1 }))).toMatchObject({
      label: '待回答',
      action: '查看问题',
      question: true,
    })
  })

  it('requires individual review of skills, outside material and schedule proposals even when several memories can be saved', () => {
    const proposal: MemoryProposal = {
      id: 'p1',
      content: '用中文回答',
      state: 'pending',
      external: false,
      origin: 'agent',
      source: { sessionId: 'chat_1' },
      createdAt: '2026-12-13T09:00:00Z',
      updatedAt: '2026-12-13T09:00:00Z',
    }
    const second = { ...proposal, id: 'p2', content: '先写结论' }
    expect(
      trustedWorkbenchMemories([
        proposal,
        { ...proposal, id: 'outside', external: true },
        { ...proposal, id: 'skill', kind: 'skill' },
        { ...proposal, id: 'schedule', kind: 'schedule' },
        { ...proposal, id: 'saved', state: 'saved' },
        { ...proposal, id: 'dismissed', state: 'dismissed' },
        second,
      ]),
    ).toEqual([proposal, second])
  })

  it('lists each readable Code session once, including no-return dispatches and both kinds of team lead', () => {
    const owned = task('chat_1', { agent: { customAgentId: 'agt_1' } })
    const others = task('chat_2', { agent: { customAgentId: 'agt_2' } })
    const dispatch = (id: string, targetSessionId: string, fields: Partial<HandoffSummary> = {}) =>
      handoff(id, { targetSessionId, agentDispatched: true, ...fields })
    const team = (leadSessionId: string, state: TeamSummary['state']): TeamSummary => ({
      id: 'team_' + leadSessionId,
      leadSessionId,
      state,
      members: [],
      createdAt: owned.updatedAt,
      updatedAt: owned.updatedAt,
    })
    const snapshot = {
      device: { dataScope: 'all', scopes: ['view'] } as AppSnapshot['device'],
      tasks: [owned, others, task('code'), task('manual'), task('unrelated'), task('silent', { archived: true })],
      handoffs: [
        // A late delivery edit on an earlier receipt cannot replace the most recent dispatch.
        dispatch('original', 'code', { status: 'returned', updatedAt: '2026-12-07T12:00:00.000Z', hasDeliveryDraft: true }),
        dispatch('retry', 'code'),
        dispatch('none', 'silent', { returnScope: 'none' }),
        handoff('human', { targetSessionId: 'manual' }),
        dispatch('other', 'unrelated', { sourceSessionId: others.id }),
        dispatch('missing', 'not-visible'),
        dispatch('removed', 'unrelated', { status: 'closed' }),
        dispatch('revoked', 'unrelated', { status: 'withdrawn' }),
        dispatch('hidden', 'unrelated', { sourceSessionId: 'not-visible' }),
        dispatch('peer', others.id),
      ],
      teams: [team(owned.id, 'returned'), team('code', 'running'), team('manual', 'running'), team(others.id, 'running')],
    }
    const result = agentWork(snapshot, 'agt_1')
    expect(result.code.map(row => [row.task.id, row.handoff.id, row.dispatches])).toEqual([
      ['code', 'retry', 2],
      ['silent', 'none', 1],
    ])
    const projection = agentWorkbenchData({ ...snapshot, automations: [] }, 'agt_1')
    expect(projection.readyDeliveries.map(item => item.handoff.id)).toEqual(['original'])
    expect(agentActiveCode(snapshot, 'agt_1')).toMatchObject([{ group: 'running', team: { id: 'team_code' }, dispatches: 2 }])
    expect(projection.waitingReturn.some(item => item.handoff.id === 'none')).toBe(false)
    expect(projection.returnedDelegated.some(item => item.handoff.id === 'none')).toBe(true)
    expect(result.teams.map(row => row.leadSessionId)).toEqual(['code', 'chat_1'])
    expect(agentWork({ ...snapshot, device: { ...snapshot.device, dataScope: 'work' } }, 'agt_1')).toMatchObject({ code: [], teams: [] })
    expect(agentWork({ ...snapshot, device: { ...snapshot.device, scopes: ['run'] } }, 'agt_1')).toMatchObject({ code: [], teams: [] })
    expect(agentActiveCode({ ...snapshot, device: { ...snapshot.device, dataScope: 'work' } }, 'agt_1')).toEqual([])
    expect(agentActiveCode({ ...snapshot, device: { ...snapshot.device, scopes: ['run'] } }, 'agt_1')).toEqual([])
  })

  it('brings each open member decision back only to the visible dispatching chat or direct lead', () => {
    const lead = task('chat_1', { agent: { customAgentId: 'agt_1' } })
    const team = {
      id: 'team',
      leadSessionId: 'code',
      state: 'running',
      createdAt: lead.updatedAt,
      updatedAt: lead.updatedAt,
      members: [{ itemId: 'editor', name: '编辑', harnessId: 'standard', title: '检查', sessionId: 'member', state: 'waiting' }],
    } satisfies TeamSummary
    const member = task('member', {
      teamOf: { teamId: team.id, leadSessionId: 'code' },
      status: 'waiting-approval',
      board: { group: 'attention', reason: 'approval' },
    })
    const snapshot = {
      device: { dataScope: 'all', scopes: ['view'] } as AppSnapshot['device'],
      tasks: [lead, task('code'), member],
      automations: [],
      handoffs: [handoff('dispatch', { agentDispatched: true, targetSessionId: 'code' })],
      teams: [team],
    }
    const none = new Set<string>()
    const decisions = delegatedAttention(snapshot, none, lead.id)
    expect([...decisions.values()]).toEqual([{ owner: 'agt_1', member: '编辑', target: member }])
    expect(needsOf(snapshot, 'agt_1')).toHaveLength(1)
    expect(agentActiveCode(snapshot, 'agt_1')).toMatchObject([{ group: 'attention', team: { id: team.id } }])
    expect(needsOf({ ...snapshot, teams: [{ ...team, members: [...team.members, ...team.members] }] }, 'agt_1')).toHaveLength(1)
    expect(needsOf(snapshot, 'agt_2')).toHaveLength(0)
    expect(delegatedAttention(snapshot, none, 'other').size).toBe(0)
    expect(delegatedAttention(snapshot, new Set([member.id])).size).toBe(0)
    const other = task('other', { agent: { customAgentId: 'agt_2' } })
    const shared = {
      ...snapshot,
      tasks: [...snapshot.tasks, other],
      handoffs: [...snapshot.handoffs, handoff('direct', { sourceSessionId: other.id, targetSessionId: member.id })],
    }
    expect(delegatedAttention(shared, none, lead.id).get(member.id)?.owner).toBe('agt_1')
    expect(delegatedAttention(shared, none).get(member.id)?.owner).toBe('agt_2')
    expect(needsOf(shared, 'agt_1')).toHaveLength(0)
    expect(needsOf(shared, 'agt_2')).toHaveLength(1)
    expect(delegatedAttention({ ...snapshot, handoffs: [] }, none).size).toBe(0)
    expect(delegatedAttention({ ...snapshot, teams: [{ ...team, state: 'returned' }] }, none).size).toBe(0)
    const settled = { ...team, members: [{ ...team.members[0]!, state: 'done' as const }] }
    expect(delegatedAttention({ ...snapshot, teams: [settled] }, none).size).toBe(0)
    expect(delegatedAttention({ ...snapshot, tasks: [lead, member] }, none).size).toBe(0)
    expect(delegatedAttention({ ...snapshot, device: { ...snapshot.device, dataScope: 'work' } }, none).size).toBe(0)
    const direct = { ...snapshot, handoffs: [], teams: [{ ...team, leadSessionId: lead.id }] }
    expect(delegatedAttention(direct, none).size).toBe(0)
    expect(
      delegatedAttention({ ...direct, tasks: [lead, { ...member, teamOf: { teamId: team.id, leadSessionId: lead.id } }] }, none).has(
        member.id,
      ),
    ).toBe(true)
  })

  it('keeps a carried result visible without approving an unrelated later turn of its target', () => {
    const source = task('chat_1', { agent: { customAgentId: 'agt_1' }, status: 'waiting-approval' })
    const current = task('current', { status: 'waiting-approval' })
    const later = task('later', { status: 'waiting-approval', updatedAt: '2026-12-07T11:00:00.000Z' })
    const snapshot = {
      device: { dataScope: 'all', scopes: ['view'] } as AppSnapshot['device'],
      tasks: [source, current, later],
      handoffs: [
        handoff('active', { agentDispatched: true, targetSessionId: current.id }),
        handoff('held', {
          agentDispatched: true,
          targetSessionId: later.id,
          status: 'returned',
          agentDelivery: { state: 'carry', reason: 'unattended', since: source.updatedAt },
        }),
      ],
    }
    const data = agentWorkbenchData(snapshot, 'agt_1')
    expect(data.attentionDelegated.map(item => item.handoff.id).toSorted()).toEqual(['active', 'held'])
    expect(
      workbenchApprovalTasks(data)
        .map(item => item.id)
        .toSorted(),
    ).toEqual(['chat_1', 'current'])
  })

  it('keeps a no-return receipt in history when a follow-up takes over the same session', () => {
    const source = task('chat_1', { agent: { customAgentId: 'agt_1' } })
    const original = handoff('first', { agentDispatched: true, targetSessionId: 'code', returnScope: 'none' })
    const next = handoff('next', { agentDispatched: true, targetSessionId: 'code' })
    const snapshot = {
      device: { dataScope: 'all', scopes: ['view'] } as AppSnapshot['device'],
      tasks: [source, task('code', { status: 'running' })],
      handoffs: [original, next],
    }
    const running = agentWorkbenchData(snapshot, 'agt_1')
    expect(running.runningDelegated.map(item => item.handoff.id)).toEqual(['next'])
    expect(running.returnedDelegated.map(item => item.handoff.id)).toEqual(['first'])
    const target = task('code', { status: 'waiting-approval', board: { group: 'attention', reason: 'approval' } })
    const waiting = { ...snapshot, tasks: [source, target] }
    expect(agentWorkbenchData(waiting, 'agt_1').attentionDelegated.map(item => item.handoff.id)).toEqual(['next'])
    const none = new Set<string>()
    expect([...delegatedAttention(waiting, none, source.id).keys()]).toEqual(['code'])
    const later = { ...waiting, handoffs: [original, { ...next, status: 'returned' as const }] }
    expect(needsOf(later, 'agt_1')).toHaveLength(0)
    expect(delegatedAttention(later, none, source.id).size).toBe(0)
    expect(delegatedAttention(later, none).size).toBe(0)
  })

  it('does not route a new team’s decisions to a dispatch that already returned', () => {
    const source = task('chat_1', { agent: { customAgentId: 'agt_1' } })
    const at = '2026-12-07T11:00:00.000Z'
    const member = task('member', {
      teamOf: { teamId: 'team', leadSessionId: 'code' },
      status: 'waiting-approval',
      board: { group: 'attention', reason: 'approval' },
      updatedAt: at,
    })
    const team = {
      id: 'team',
      leadSessionId: 'code',
      state: 'running',
      createdAt: at,
      updatedAt: at,
      members: [{ itemId: 'check', name: '复核', harnessId: 'standard', title: '检查', sessionId: member.id, state: 'waiting' }],
    } satisfies TeamSummary
    const snapshot = {
      device: { dataScope: 'all', scopes: ['view'] } as AppSnapshot['device'],
      tasks: [source, task('code'), member],
      handoffs: [handoff('done', { agentDispatched: true, targetSessionId: 'code', status: 'returned' })],
      teams: [team],
    }
    const none = new Set<string>()
    expect(teamDecisions(snapshot, none)).toEqual([])
    expect(delegatedAttention(snapshot, none, source.id).size).toBe(0)
    expect(needsOf(snapshot, 'agt_1')).toHaveLength(0)
  })

  it('ranks waiting sessions above active and recently completed work', () => {
    const source = task('chat_1', { agent: { customAgentId: 'agt_1' } })
    const work = [
      task('finished', { updatedAt: '2026-12-07T10:30:00.000Z' }),
      task('running', { status: 'running' }),
      task('waiting', { status: 'waiting-approval', board: { group: 'attention', reason: 'approval' } }),
    ]
    const snapshot = {
      device: { dataScope: 'all', scopes: ['view'] } as AppSnapshot['device'],
      tasks: [source, ...work],
      handoffs: work.map(item => handoff(item.id, { targetSessionId: item.id, agentDispatched: true })),
    }
    expect(agentWork(snapshot, 'agt_1').code.map(row => row.task.id)).toEqual(['waiting', 'running', 'finished'])
  })

  it('groups actionable dispatches before live work and ignores independent turns after a result has returned', () => {
    const since = '2026-12-07T10:06:00.000Z'
    const later = '2026-12-07T12:00:00.000Z'
    const items = [
      task('running', { status: 'running', updatedAt: later }),
      task('approval', { status: 'running' }),
      task('question', { status: 'running', pendingQuestions: 1 }),
      task('failed', { status: 'failed', board: { group: 'attention', reason: 'failed' } }),
      task('archived', { archived: true, status: 'waiting-approval' }),
    ]
    const returned = (id: string, fields: Partial<HandoffSummary> = {}) =>
      handoff(id, { targetSessionId: id, agentDispatched: true, status: 'returned', ...fields })
    const snapshot = {
      device: { dataScope: 'all', scopes: ['view'] } as AppSnapshot['device'],
      approvals: [{ sessionId: 'approval' }] as AppSnapshot['approvals'],
      tasks: [
        task('chat_1', { agent: { customAgentId: 'agt_1' } }),
        ...items,
        task('draft', { updatedAt: later }),
        task('carry'),
        task('new-approval', { status: 'waiting-approval', updatedAt: later }),
        task('new-run', { status: 'running', updatedAt: later }),
        task('new-failure', { status: 'failed', updatedAt: later, board: { group: 'attention', reason: 'failed' } }),
      ],
      handoffs: [
        ...items.map(item => handoff(item.id, { targetSessionId: item.id, agentDispatched: true })),
        returned('draft', { hasDeliveryDraft: true }),
        returned('carry', { updatedAt: since, agentDelivery: { state: 'carry', reason: 'hourly-limit', since } }),
        returned('new-approval'),
        returned('new-run', { updatedAt: since }),
        returned('new-failure'),
      ],
    }
    const active = agentActiveCode(snapshot, 'agt_1')
    expect(active.map(row => [row.task.id, row.group])).toEqual([
      ['carry', 'attention'],
      ['draft', 'attention'],
      ['approval', 'attention'],
      ['failed', 'attention'],
      ['question', 'attention'],
      ['running', 'running'],
    ])
    const all = agentWork(snapshot, 'agt_1').code
    expect(all.slice(0, active.length)).toEqual(active)
    expect(all.slice(active.length).map(row => [row.task.id, row.group])).toEqual([
      ['new-run', 'settled'],
      ['new-approval', 'settled'],
      ['new-failure', 'settled'],
      ['archived', 'settled'],
    ])
    const next = { ...snapshot, approvals: [], handoffs: [...snapshot.handoffs, returned('running')] }
    expect(agentActiveCode(next, 'agt_1').map(row => row.task.id)).toEqual(['carry', 'draft', 'failed', 'question', 'approval'])
    expect(agentWork(next, 'agt_1').code.find(row => row.task.id === 'running')).toMatchObject({ group: 'settled', dispatches: 2 })
    expect(agentActiveCode(snapshot, 'agt_1')).toBe(active)
  })

  it('reads each snapshot collection once across an entire roster and its workbenches', () => {
    let visits = 0
    function counted<T>(items: T[]) {
      return new Proxy(items, {
        get(list, key, receiver) {
          if (typeof key === 'string' && /^\d+$/u.test(key)) visits++
          return Reflect.get(list, key, receiver)
        },
      })
    }
    const owners = Array.from({ length: 64 }, (_, n) => `agent_${n}`)
    const chats = owners.map(id => task(id, { agent: { customAgentId: id } }))
    const handoffs = owners.flatMap(sourceSessionId =>
      Array.from({ length: 4 }, (_, n) => {
        const id = `${sourceSessionId}_code_${n}`
        return handoff(id, { sourceSessionId, targetSessionId: id, agentDispatched: true })
      }),
    )
    const snapshot = {
      device: { dataScope: 'all', scopes: ['view'] } as AppSnapshot['device'],
      tasks: counted([...chats, ...handoffs.map(item => task(item.id, { status: 'running' }))]),
      handoffs: counted(handoffs),
      automations: counted(owners.map(id => schedule(id, { customAgentId: id }))),
      teams: counted(
        chats.map((chat): TeamSummary => ({
          id: 'team_' + chat.id,
          leadSessionId: chat.id,
          state: 'running',
          members: [],
          createdAt: chat.updatedAt,
          updatedAt: chat.updatedAt,
        })),
      ),
    }
    for (const owner of owners) {
      expect(agentActiveCode(snapshot, owner)).toHaveLength(4)
      expect(agentWork(snapshot, owner).teams).toHaveLength(1)
      expect(agentWorkbenchData(snapshot, owner).schedules).toHaveLength(1)
    }
    const once = snapshot.tasks.length + snapshot.handoffs.length + snapshot.automations.length + snapshot.teams.length
    expect(visits).toBe(once)
    // The one list costs a fixed number of passes over the conversations, and an Agent's part of it none.
    const customAgents = owners.map(id => ({ id, name: id })) as unknown as NonNullable<AppSnapshot['customAgents']>
    const list = needsYouOf([], Object.assign(snapshot, { approvals: [], customAgents }) as unknown as AppSnapshot)
    const passes = (visits - once) / snapshot.tasks.length
    for (const owner of owners) expect(needsYouIn(list, { agent: owner })).toEqual([])
    expect((visits - once) / snapshot.tasks.length).toBe(passes)
    expect(passes).toBe(3)
  })

  it('partitions every active topic and delegated handoff into disjoint buckets, as many as the list has', () => {
    const snapshot: Pick<AppSnapshot, 'tasks' | 'handoffs' | 'automations' | 'agentChats' | 'agentProposals' | 'catalog'> = {
      catalog: {
        features: { singleAgentChat: true },
        harnesses: [],
        providers: [],
        workspaces: [],
        defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'default' },
      },
      agentChats: { agt_1: { state: 'ready', sessionId: 'chat_1' } },
      agentProposals: { agt_1: { pending: 2, at: '2026-12-07T10:09:00.000Z' } },
      tasks: [
        task('chat_1', { agent: { customAgentId: 'agt_1' }, status: 'running', board: { group: 'running' } }),
        task('thread_ext', {
          agent: { customAgentId: 'agt_1' },
          status: 'waiting-approval',
          board: { group: 'attention', reason: 'approval' },
        }),
        task('sched_run', {
          agent: { customAgentId: 'agt_1' },
          automationId: 'auto_1',
          status: 'idle',
        }),
        task('code_wait', { status: 'waiting-approval', board: { group: 'attention', reason: 'approval' } }),
        task('code_run', { status: 'running', board: { group: 'running' } }),
        task('code_open', { status: 'idle' }),
        task('code_deliver', { status: 'idle' }),
        task('code_done', { status: 'idle' }),
      ],
      handoffs: [
        handoff('h_wait', { targetSessionId: 'code_wait', status: 'started' }),
        handoff('h_fail', { status: 'start-failed' }),
        handoff('h_unknown', { status: 'start-unknown' }),
        handoff('h_starting', { status: 'starting' }),
        handoff('h_run', { targetSessionId: 'code_run', status: 'started' }),
        handoff('h_open', { targetSessionId: 'code_open', status: 'started' }),
        handoff('h_deliver', { targetSessionId: 'code_deliver', status: 'returned', hasDeliveryDraft: true }),
        handoff('h_done', { targetSessionId: 'code_done', status: 'returned' }),
        handoff('h_closed', { status: 'closed' }),
      ],
      automations: [
        schedule('auto_1', {
          lastRun: { state: 'completed', trigger: 'schedule', at: '2026-12-07T09:00:00.000Z', sessionId: 'sched_run' },
        }),
      ],
    }

    const wb = agentWorkbenchData(snapshot, 'agt_1')
    expect(wb.attentionSessions.map(item => item.id)).toEqual(['thread_ext'])
    expect(wb.runningSessions.map(item => item.id)).toEqual(['chat_1'])
    expect(wb.attentionDelegated.map(item => item.handoff.id).toSorted()).toEqual(['h_fail', 'h_unknown', 'h_wait'])
    expect(wb.readyDeliveries.map(item => item.handoff.id)).toEqual(['h_deliver'])
    expect(wb.runningDelegated.map(item => item.handoff.id).toSorted()).toEqual(['h_run', 'h_starting'])
    expect(wb.waitingReturn.map(item => item.handoff.id)).toEqual(['h_open'])
    expect(wb.returnedDelegated.map(item => item.handoff.id)).toEqual(['h_done'])
    expect(wb.otherTopics.map(item => item.id).toSorted()).toEqual(['sched_run', 'thread_ext'])
    expect(wb.recentRuns).toHaveLength(1)
    expect(wb.pendingProposals).toBe(2)

    // Partition completeness & disjointness over active (non-closed, non-withdrawn) handoffs:
    const allDelegatedIds = [
      ...wb.attentionDelegated,
      ...wb.readyDeliveries,
      ...wb.runningDelegated,
      ...wb.waitingReturn,
      ...wb.returnedDelegated,
    ].map(item => item.handoff.id)
    expect(new Set(allDelegatedIds).size).toBe(allDelegatedIds.length)
    expect(allDelegatedIds.toSorted()).toEqual(['h_deliver', 'h_done', 'h_fail', 'h_open', 'h_run', 'h_starting', 'h_unknown', 'h_wait'])

    // 1 waiting topic + 3 dispatches that need a decision + 1 result to hand on + its proposals, which are one thing.
    const needs = needsOf(snapshot, 'agt_1')
    expect(needs).toHaveLength(6)
    expect(needs.find(item => item.kind === 'proposals')?.requests).toBe(2)
  })

  it('puts a returned result the Agent has not received where the person sees it, and says so', () => {
    const since = '2026-12-07T10:06:00.000Z'
    const snapshot = {
      agentChats: { agt_1: { state: 'ready' as const, sessionId: 'chat_1' } },
      tasks: [
        task('chat_1', { agent: { customAgentId: 'agt_1' }, status: 'idle' }),
        task('code_held', { status: 'idle' }),
        task('code_sending', { status: 'idle' }),
        task('code_got', { status: 'idle' }),
      ],
      handoffs: [
        handoff('h_held', {
          targetSessionId: 'code_held',
          status: 'returned',
          agentDelivery: { state: 'carry', reason: 'hourly-limit', since },
        }),
        handoff('h_sending', { targetSessionId: 'code_sending', status: 'returned', agentDelivery: { state: 'waiting', since } }),
        handoff('h_got', { targetSessionId: 'code_got', status: 'returned', agentDelivery: { state: 'sent', since } }),
      ],
      automations: [],
    }
    const wb = agentWorkbenchData(snapshot, 'agt_1')
    // Held for the person's next message: it needs them, so it counts.
    expect(needsOf(snapshot, 'agt_1').map(item => item.kind)).toEqual(['dispatch'])
    expect(wb.attentionDelegated.map(item => item.handoff.id)).toEqual(['h_held'])
    expect(wb.waitingReturn.map(item => item.handoff.id)).toEqual(['h_sending'])
    expect(wb.returnedDelegated.map(item => item.handoff.id)).toEqual(['h_got'])

    const held = agentDeliveryWords(snapshot.handoffs[0]!)
    expect(held).toMatchObject({ word: '随你的下一条消息交回 Agent', tone: 'warn', carry: true })
    expect(held?.reason).toBeTruthy()
    expect(agentDeliveryWords(snapshot.handoffs[1]!)).toMatchObject({ word: '正在交给 Agent', tone: 'running', carry: false })
    expect(agentDeliveryWords(snapshot.handoffs[2]!)).toMatchObject({ word: 'Agent 已收到', tone: 'done' })
    // A handoff without delivery news (a person's own, or an older Host) says nothing extra.
    expect(agentDeliveryWords(handoff('h_plain', { status: 'returned' }))).toBeUndefined()
  })

  it('keeps stopping sessions in running rather than attention', () => {
    const snapshot = {
      tasks: [
        task('chat_1', {
          agent: { customAgentId: 'agt_1' },
          status: 'waiting-approval',
          board: { group: 'attention', reason: 'approval' },
        }),
      ],
      handoffs: [],
      automations: [],
    }
    const wb = agentWorkbenchData(snapshot, 'agt_1', new Set(['chat_1']))
    expect(wb.attentionSessions).toHaveLength(0)
    expect(wb.runningSessions.map(item => item.id)).toEqual(['chat_1'])
  })
})

describe('Agent home routing and templates', () => {
  it('routes tab=home to the Agent workbench and keeps newTopicShowing false on Home', () => {
    const snapshot = {
      catalog: { features: { singleAgentChat: true } } as AppSnapshot['catalog'],
      agentChats: { agt_1: { state: 'ready' as const, sessionId: 'chat_1' } },
    }
    expect(openAgent({ id: 'agt_1', tab: 'home' }, snapshot)).toEqual({
      kind: 'page',
      target: { id: 'agt_1', tab: 'home' },
    })
    expect(openAgent({ id: 'agt_1', tab: 'delegate' }, snapshot)).toEqual({
      kind: 'topic',
      sessionId: 'chat_1',
      owner: 'agt_1',
    })
    expect(newTopicShowing({ entry: 'agents', myAgent: { id: 'agt_1', tab: 'home' } }, 'agt_1')).toBe(false)
    expect(newTopicShowing({ entry: 'agents', myAgent: { id: 'agt_1' } }, 'agt_1')).toBe(true)
  })

  it('includes explicit creation-time grants only when local and supported by the chosen Harness', () => {
    const standard = { ...testHarness('standard', { kind: 'builtin' }), agentContext: 'private' as const, skills: 'native' as const }
    const acpNoServer = { ...testHarness('codex', { kind: 'agent' }), agentContext: 'first-turn' as const }
    const base = {
      harnessId: 'standard',
      avatar: { kind: 'face' as const, bracket: 'round' as const, eyes: 'dot' as const, hue: 'pine' as const },
      name: '研发统筹',
      description: '统筹任务',
      instructions: '先给结论',
      canDispatchCode: true,
      canSearchWeb: true,
      canUseGitHub: true,
      githubRepos: ['latch-code/latch'],
    }
    expect(helperRequest(standard, base)).toMatchObject({
      canDispatchCode: true,
      canSearchWeb: true,
      canUseGitHub: true,
      githubRepos: ['latch-code/latch'],
    })
    // External harness without server skills cannot initiate code dispatch/web search; GitHub still works.
    const external = helperRequest(acpNoServer, base)
    expect(external).toMatchObject({ canDispatchCode: false, canConsultAgents: false, canSearchWeb: false })
    expect(external).toMatchObject({ canUseGitHub: true, githubRepos: ['latch-code/latch'] })
    // Work-computer agents carry no local grants.
    const remote = helperRequest(standard, base, { hostId: 'a'.repeat(52), agentId: 'agt_remote' })
    expect(remote).not.toHaveProperty('canDispatchCode')
    expect(remote).not.toHaveProperty('canSearchWeb')
    expect(remote).not.toHaveProperty('canUseGitHub')
    expect(remote).not.toHaveProperty('githubRepos')
  })

  it('provides curated templates and capability-aware opening actions without breaking default starters', () => {
    const list = agentTemplates()
    expect(list.length).toBeGreaterThanOrEqual(5)
    for (const item of list) {
      expect(findAgentTemplate(item.id)?.name).toBe(item.name)
      expect(item.instructions.trim().length).toBeGreaterThan(20)
      expect(templateBadges(item).length).toBeGreaterThan(0)
    }

    const defaultOpening = openingActions({
      description: '查资料，写成一页摘要',
      abilities: [],
      mode: 'agent',
      schedules: [],
      canAutomate: false,
      project: undefined,
    })
    expect(defaultOpening.map(item => item.label)).toEqual(['查资料，写成一页摘要', '记住一件事', '拆解下一步'])

    const poweredOpening = openingActions({
      description: '统筹任务',
      abilities: ['files'],
      mode: 'agent',
      schedules: [],
      canAutomate: true,
      project: 'latch',
      canDispatchCode: true,
      canUseGitHub: true,
      canSearchWeb: true,
    })
    expect(poweredOpening.map(item => item.id)).toEqual(['duty', 'dispatch-code', 'github-read', 'web-research', 'folder'])
  })
})
