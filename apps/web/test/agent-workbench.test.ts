import { describe, expect, it } from 'vitest'
import { testHarness } from '@latch-code/testkit'
import type { AppSnapshot, AutomationSummary, HandoffSummary, TaskSummary, TeamSummary } from '@latch-code/protocol'
import { openAgent, newTopicShowing } from '../src/agents/chat.ts'
import { helperRequest } from '../src/agents/HelperCreate.tsx'
import { openingActions } from '../src/agents/opening.ts'
import { agentTemplates, findAgentTemplate, templateBadges } from '../src/agents/templates.ts'
import { agentNeedsYouCount, agentWork, agentWorkbenchData } from '../src/agents/workbench.ts'
import { delegatedAttention } from '../src/agents/DelegatedAttention.tsx'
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
        dispatch('original', 'code', { status: 'returned', updatedAt: owned.updatedAt }),
        dispatch('retry', 'code'),
        dispatch('none', 'silent', { returnScope: 'none' }),
        handoff('human', { targetSessionId: 'manual' }),
        dispatch('other', 'unrelated', { sourceSessionId: others.id }),
        dispatch('missing', 'not-visible'),
        dispatch('removed', 'unrelated', { status: 'closed' }),
      ],
      teams: [team(owned.id, 'returned'), team('code', 'running'), team('manual', 'running'), team(others.id, 'running')],
    }
    const result = agentWork(snapshot, 'agt_1')
    expect(result.code.map(row => [row.task.id, row.handoff.id, row.dispatches])).toEqual([
      ['code', 'retry', 2],
      ['silent', 'none', 1],
    ])
    const projection = agentWorkbenchData({ ...snapshot, automations: [] }, 'agt_1')
    expect(projection.waitingReturn.some(item => item.handoff.id === 'none')).toBe(false)
    expect(projection.returnedDelegated.some(item => item.handoff.id === 'none')).toBe(true)
    expect(result.teams.map(row => row.leadSessionId)).toEqual(['code', 'chat_1'])
    expect(agentWork({ ...snapshot, device: { ...snapshot.device, dataScope: 'work' } }, 'agt_1')).toMatchObject({ code: [], teams: [] })
    expect(agentWork({ ...snapshot, device: { ...snapshot.device, scopes: ['run'] } }, 'agt_1')).toMatchObject({ code: [], teams: [] })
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
    expect(agentNeedsYouCount(snapshot, 'agt_1')).toBe(1)
    expect(agentNeedsYouCount(snapshot, 'agt_2')).toBe(0)
    expect(delegatedAttention(snapshot, none, 'other').size).toBe(0)
    expect(delegatedAttention(snapshot, new Set([member.id])).size).toBe(0)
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

  it('partitions every active topic and delegated handoff into disjoint buckets with exact needsYouCount', () => {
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

    // needsYouCount = 1 attention session + 3 attention delegated + 1 ready delivery + 2 pending proposals = 7
    expect(wb.needsYouCount).toBe(7)
    expect(agentNeedsYouCount(snapshot, 'agt_1')).toBe(7)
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
    expect(wb.attentionDelegated.map(item => item.handoff.id)).toEqual(['h_held'])
    expect(wb.waitingReturn.map(item => item.handoff.id)).toEqual(['h_sending'])
    expect(wb.returnedDelegated.map(item => item.handoff.id)).toEqual(['h_got'])
    expect(wb.needsYouCount).toBe(1)

    const held = agentDeliveryWords(snapshot.handoffs[0]!)
    expect(held).toMatchObject({ word: '等你下次发消息时带给 Agent', tone: 'warn', carry: true })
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
    expect(wb.needsYouCount).toBe(0)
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
    expect(external).not.toHaveProperty('canDispatchCode')
    expect(external).not.toHaveProperty('canSearchWeb')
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
    expect(poweredOpening.map(item => item.id)).toEqual(['dispatch-code', 'github-read', 'web-research'])
  })
})
