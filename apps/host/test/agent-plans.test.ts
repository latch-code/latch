import { describe, expect, it } from 'vitest'
import type { CustomAgent, HarnessInfo, ModelRef, TaskSummary } from '@latch-code/protocol'
import { testHarness } from '@latch-code/testkit'
import { AgentPlans } from '../src/agent-plans.ts'

const PROJECT: ModelRef = { providerId: 'project-service', model: 'project-model' }
const HOST: ModelRef = { providerId: 'host-service', model: 'host-model' }

function agent(change: Partial<CustomAgent>): CustomAgent {
  return {
    id: 'agt_00000000-0000-4000-8000-000000000000',
    name: 'Reviewer',
    description: '',
    harnessId: 'codex',
    mode: 'agent',
    instructions: '',
    skills: [],
    avatar: 'a1' as unknown as CustomAgent['avatar'],
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...change,
  }
}

/** Plans over one saved Agent and two Harnesses, with a project whose default model both can use. */
function plans(saved: CustomAgent) {
  const harnesses: Record<string, HarnessInfo> = {
    standard: { ...testHarness('standard', { kind: 'builtin', label: 'Latch 内置' }), agentContext: 'private', skills: 'native' },
    codex: { ...testHarness('codex', { kind: 'agent', label: 'Codex' }), agentContext: 'first-turn', skills: 'server' },
  }
  return new AgentPlans({
    agents: {
      record: () => saved,
      general: () => undefined,
      memories: () => [],
      definitionHash: () => 'definition',
    } as never,
    harness: id => harnesses[id],
    plugins: () => [],
    skills: () => [],
    skillBodies: () => [],
    defaultModel: () => HOST,
    modelAvailable: () => true,
    providerOwner: id => id,
    revisions: ids => ({ revisions: Object.fromEntries(ids.map(id => [id, 'r'])), hashed: ids, persistent: true }),
    projectUsable: () => true,
    projectModel: projectId => (projectId === 'project' ? PROJECT : undefined),
    automationAllowed: () => true,
    environment: () => null,
  })
}

const run = (saved: CustomAgent, change: Record<string, unknown> = {}) =>
  plans(saved).automation({ customAgentId: saved.id, projectId: 'project', ...change } as never, 'manual')

it('counts a whole roster in one pass over the visible sessions, including archives but excluding room and review children', () => {
  const agents = Array.from({ length: 16 }, (_, i) => agent({ id: `owner-${i}` }))
  let reads = 0
  const tasks: TaskSummary[] = agents.flatMap(({ id, updatedAt }) =>
    [
      {},
      { archived: true },
      { roomOf: { agentId: id, roomId: 'room' } },
      { reviewOf: { reviewId: 'review', sourceSessionId: 'source' } },
    ].map((extra, index) => ({
      id: `${id}/${index}`,
      title: 'Session',
      status: 'idle' as const,
      harnessId: 'standard',
      updatedAt,
      get agent() {
        reads++
        return { customAgentId: id }
      },
      ...extra,
    })),
  )
  const summaries = plans(agents[0]!).summaries(agents, tasks)
  expect(summaries.map(row => row.sessionCount)).toEqual(agents.map(() => 2))
  expect(reads).toBeLessThanOrEqual(tasks.length)
})

describe("the model of an Agent's scheduled run", () => {
  it("takes the run's own, then the Agent's, then the project's default, then the Host's where the Harness has none", () => {
    const builtin = agent({ harnessId: 'standard' })
    expect(run(builtin, { model: { providerId: 'run', model: 'run-model' } }).model).toEqual({ providerId: 'run', model: 'run-model' })
    expect(run(agent({ harnessId: 'standard', model: { providerId: 'own', model: 'own-model' } })).model).toEqual({
      providerId: 'own',
      model: 'own-model',
    })
    expect(run(builtin).model).toEqual(PROJECT)
    expect(run(builtin, { projectId: undefined }).model).toEqual(HOST)
    // A Harness with its own models: the project's default routes it through Latch; without one it keeps its own.
    expect(run(agent({})).model).toEqual(PROJECT)
    expect(run(agent({}), { projectId: undefined }).model).toBeUndefined()
  })

  it('keeps wider Standard defaults in foreground Agent chats and preserves read-only automations', () => {
    const saved = agent({ harnessId: 'standard', engineOptions: { '~mode': 'never' } })
    const configured = plans(saved)
    expect(configured.selection(saved, {}).config).toEqual([{ configId: 'mode', value: 'never' }])
    expect(configured.selection(saved, { mode: 'chat' }).config).toBeUndefined()
    for (const trigger of ['manual', 'schedule'] as const) {
      expect(configured.automation({ customAgentId: saved.id }, trigger).config).toBeUndefined()
    }
    const readOnly = { ...saved, engineOptions: { mode: 'plan' } }
    expect(plans(readOnly).automation({ customAgentId: saved.id }).config).toEqual([{ configId: 'mode', value: 'plan' }])
  })

  it("leaves an Agent's own picks for its Harness alone: a model among them is the Agent's choice, before the project's default", () => {
    const picked = agent({ engineOptions: { model: 'gpt-own', thought_level: 'high' } })
    const plan = run(picked)
    expect(plan.model).toBeUndefined()
    expect(plan.config).toEqual([
      { configId: 'model', value: 'gpt-own' },
      { configId: 'thought_level', value: 'high' },
    ])
    // An Agent's explicit service model still routes, whatever else it picked.
    expect(run(agent({ engineOptions: { thought_level: 'high' }, model: { providerId: 'own', model: 'own-model' } })).model).toEqual({
      providerId: 'own',
      model: 'own-model',
    })
  })
})

it('delivers a personal procedure only to its owner through the selected Harness', () => {
  const skill = {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Weekly notes',
    description: 'When preparing a weekly brief',
    content: 'Start with the decisions from Friday.',
  }
  const owner = agent({ ownSkills: [skill] })
  const acp = run(owner).agentContext!
  expect(acp.skillBodies).toEqual([{ ...skill, id: `agent/${owner.id}/${skill.id}` }])
  expect(acp.brief?.segments.map(item => item.text).join(' ')).toContain(skill.name)
  expect(run(agent({ ownSkills: [skill], harnessId: 'standard' })).agentContext?.instructions).toContain(skill.content)
  expect(run(agent({})).agentContext?.skillBodies).toBeUndefined()
  expect(run(agent({ harnessId: 'standard' })).agentContext?.instructions).not.toContain(skill.content)
})

it('resends current skills on a cold cache and retains edits made while a first turn starts', () => {
  const saved = agent({})
  const planner = plans(saved)
  const delivered = planner.prepareSessionLiveSync(saved.id, 'codex', 'all')
  saved.ownSkills = [
    { id: '00000000-0000-4000-8000-000000000001', name: 'Triage', description: 'When a request fails', content: 'Compare baseline' },
  ]
  delivered('starting')
  for (const session of ['starting', 'cold']) {
    const pending = () => planner.peekSessionLiveSyncNote(session, saved.id, 'codex', 'all')
    const first = pending()
    expect(first.note?.segments.map(segment => segment.text).join(' ')).toContain('Compare baseline')
    expect(pending().note).toEqual(first.note)
    first.commit()
    expect(pending().note).toBeUndefined()
  }
  saved.ownSkills = []
  const removed = planner.sessionLiveSyncNote('starting', saved.id, 'codex', 'all')
  expect(removed?.segments.map(segment => segment.text).join(' ')).toContain('当前专属技能：无')
  expect(planner.sessionLiveSyncNote('starting', saved.id, 'codex', 'all')).toBeUndefined()
})
