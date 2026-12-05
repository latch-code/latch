// Latch has no built-in Agent any more: 我的 Agent starts empty, and the 通用 an earlier version wrote is kept as an
// ordinary Agent with the same ID once anything was in it. Every file here is hand-written, never real data.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, test, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { GENERAL_AGENT_ID, type CustomAgentList, type HarnessInfo, type ModelRef } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import {
  legacyAgentsFile,
  legacyMemory,
  seedLegacyAgents,
  testHarness,
  writeLegacyAgents,
  type LegacyAgentsFile,
} from '@latch-code/testkit'
import { AgentPlans } from '../src/agent-plans.ts'
import { Automations, type AutomationPlan } from '../src/automations.ts'
import type { AuditLog } from '../src/audit.ts'
import { CustomAgents, type AgentActor } from '../src/custom-agents.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const roots: string[] = []
const stores: CustomAgents[] = []
const services: Automations[] = []
const hosts: TestHost[] = []
afterEach(async () => {
  for (const service of services.splice(0)) await service.close()
  for (const store of stores.splice(0)) await store.close()
  for (const host of hosts.splice(0)) await host.close()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const actor: AgentActor = { actor: { deviceId: 'dev_owner', listener: 'unix' }, authorize: () => {} }
const startup = { listener: 'host' as const, via: 'startup' as const }
const AT = '2026-12-05T00:00:00.000Z'
const MODEL: ModelRef = { providerId: 'p', model: 'm' }
const digest = (value: unknown) => sha256Hex(canonicalJson(value))
type AuditEvent = Parameters<AuditLog['append']>[0]

/** A store on a data directory an earlier version left behind, and the audit it writes. */
async function legacy(file: LegacyAgentsFile | string = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'latch-general-migration-'))
  roots.push(dataDir)
  await writeLegacyAgents(dataDir, file)
  const audit = { append: vi.fn(async (_record: AuditEvent) => undefined as never) }
  const open = async () => {
    const opened = await CustomAgents.open({ dataDir, audit, now: () => Date.parse(AT) })
    stores.push(opened)
    return opened
  }
  return { dataDir, audit, open, store: await open() }
}
const settle = (store: CustomAgents, input: { skills?: string[]; referenced?: boolean } = {}) =>
  store.settleGeneral({ name: '通用', skills: input.skills ?? [], referenced: input.referenced ?? false, actor: startup })
const stored = async (dataDir: string) => JSON.parse(await readFile(join(dataDir, 'agents/custom.json'), 'utf8')) as Record<string, unknown>

test('a new data directory has no Agent at all, and nothing creates 通用', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'latch-general-migration-'))
  roots.push(dataDir)
  const store = await CustomAgents.open({ dataDir, audit: { append: vi.fn(async () => undefined as never) } })
  stores.push(store)
  expect(store.list()).toEqual([])
  expect(store.general()).toBeUndefined()
  expect(store.needsGeneralMigration()).toBe(false)
  expect(() => store.record(GENERAL_AGENT_ID)).toThrow('找不到这个 Agent')
  expect(await stored(dataDir)).toMatchObject({ version: 4, agents: [] })
  expect(await stored(dataDir)).not.toHaveProperty('general')
})

test.each([3, 2] as const)('a blank 通用 in version %i leaves no record', async version => {
  const { store, dataDir, audit } = await legacy({ version, general: null })
  expect(store.needsGeneralMigration()).toBe(true)
  expect(await settle(store)).toEqual({ kept: false })
  expect(store.general()).toBeUndefined()
  expect(store.needsGeneralMigration()).toBe(false)
  const file = await stored(dataDir)
  expect(file).toMatchObject({ version: 4 })
  expect(file).not.toHaveProperty('general')
  expect(file).not.toHaveProperty('pendingGeneral')
  expect(file).not.toHaveProperty('pendingGeneralSchedules')
  expect(audit.append.mock.calls.at(-1)?.[0]).toMatchObject({
    action: 'agent.changed',
    target: GENERAL_AGENT_ID,
    detail: { kind: 'general', operation: 'delete' },
  })
  expect(JSON.stringify(audit.append.mock.calls)).not.toContain('通用')
})

const memory = legacyMemory('mem_00000000-0000-4000-8000-000000000001', 'MY PRIVATE MEMORY')
const proposal = {
  id: 'prp_00000000-0000-4000-8000-000000000001',
  key: 'a'.repeat(64),
  content: 'A PROPOSED FACT',
  origin: 'agent',
  external: false,
  source: { sessionId: 's-1' },
  state: 'pending',
  createdAt: AT,
  updatedAt: AT,
}
const contentCases: Array<[string, LegacyAgentsFile]> = [
  ['instructions', { general: { instructions: '先说结论', skills: [] } }],
  ['a memory', { general: { skills: [] }, memories: { general: [memory] } }],
  ['a proposal', { general: { skills: [] }, proposals: { general: [proposal] } }],
  [
    'a change of a memory it saved',
    { general: { skills: [] }, changes: { general: [{ memoryId: memory.id, operation: 'delete', at: AT, previous: memory }] } },
  ],
  ['a chat', { general: { skills: [] }, chats: { general: { state: 'ready', sessionId: 's-general' } } }],
  ['a folder of its own', { general: { skills: [], home: 'helpers/general' } }],
]
test.each(contentCases)('keeps 通用 as an ordinary Agent when it has %s', async (_what, file) => {
  const { store, dataDir } = await legacy(file)
  expect(await settle(store)).toEqual({ kept: true })
  const kept = store.general()
  expect(kept).toMatchObject({
    id: GENERAL_AGENT_ID,
    name: '通用',
    description: '',
    harnessId: 'standard',
    mode: 'agent',
    skills: [],
    avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' },
    revision: 2,
    createdAt: AT,
  })
  // Reachable through the one path every Agent uses, and deletable through it.
  expect(store.record(GENERAL_AGENT_ID)).toEqual(kept)
  expect(store.find(GENERAL_AGENT_ID)).toEqual(kept)
  expect(store.list()).toEqual([])
  const file4 = await stored(dataDir)
  expect(file4).not.toHaveProperty('pendingGeneral')
  expect((file4.general as { id: string }).id).toBe(GENERAL_AGENT_ID)
  await store.remove(GENERAL_AGENT_ID, randomUUID(), actor)
  expect(store.general()).toBeUndefined()
})

test('a 通用 another record still names is kept whatever its own file holds', async () => {
  const { store } = await legacy({ general: { skills: [] } })
  expect(await settle(store, { referenced: true })).toEqual({ kept: true })
  expect(store.general()).toMatchObject({ id: GENERAL_AGENT_ID, instructions: '' })
})

test('deleting the kept 通用 goes through the path every Agent takes: audited first, and said so when the log is down', async () => {
  const { store, audit, dataDir } = await legacy({ general: { instructions: '先说结论', skills: [] }, memories: { general: [memory] } })
  await settle(store)
  const calls = audit.append.mock.calls.length
  audit.append.mockRejectedValueOnce(new Error('audit down'))
  // Removing an Agent only narrows what is here, so it is not held back by a log that is down; it reports it instead.
  expect(await store.remove(GENERAL_AGENT_ID, randomUUID(), actor)).toMatchObject({ audited: false, value: { id: GENERAL_AGENT_ID } })
  expect(audit.append.mock.calls.length).toBe(calls + 1)
  expect(audit.append.mock.calls.at(-1)?.[0]).toMatchObject({
    action: 'agent.changed',
    target: GENERAL_AGENT_ID,
    detail: { kind: 'agent', operation: 'delete', customAgentId: GENERAL_AGENT_ID },
  })
  expect(store.general()).toBeUndefined()
  expect(store.find(GENERAL_AGENT_ID)).toBeUndefined()
  const file = await stored(dataDir)
  expect(file).not.toHaveProperty('general')
  expect(JSON.stringify(file)).not.toContain(memory.content)
})

test('the kept 通用 takes the skills that were on, and drops the ones that went away', async () => {
  const chosen = await legacy({ general: { instructions: '先说结论', skills: ['web:search', 'gone:skill'] } })
  await settle(chosen.store, { skills: ['web:search', 'files:read'] })
  expect(chosen.store.general()).toMatchObject({ skills: ['web:search'] })
  // Version 3 left `skills` out to mean every enabled skill; an ordinary Agent names them.
  const all = await legacy({ general: { instructions: '全都要' } })
  await settle(all.store, { skills: ['web:search', 'files:read'] })
  expect(all.store.general()?.skills).toEqual(['web:search', 'files:read'])
})

test('64 Agents and a kept 通用 open together, and 通用 is not one of the 64', async () => {
  const agents = Array.from({ length: 64 }, (_value, index) => ({
    id: `agt_00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    name: `Agent ${index}`,
    description: '',
    harnessId: 'standard',
    mode: 'agent',
    instructions: '',
    skills: [],
    avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' },
    revision: 1,
    createdAt: AT,
    updatedAt: AT,
  }))
  const { store, open: reopen } = await legacy({ agents, general: { instructions: '先说结论', skills: [] } })
  expect(await settle(store)).toEqual({ kept: true })
  expect(store.list()).toHaveLength(64)
  expect(store.general()).toMatchObject({ id: GENERAL_AGENT_ID })
  await expect(
    store.create(
      { requestId: randomUUID(), name: '第 65 个', description: '', harnessId: 'standard', mode: 'agent', instructions: '', skills: [] },
      actor,
    ),
  ).rejects.toMatchObject({ code: 'agent-limit' })
  // A full store still opens, so nobody is locked out of their own records.
  await store.close()
  stores.splice(stores.indexOf(store), 1)
  const again = await reopen()
  expect(again.list()).toHaveLength(64)
  expect(again.general()).toMatchObject({ id: GENERAL_AGENT_ID })
})

test('runs once: a second settle writes nothing and changes nothing', async () => {
  const { store, audit, dataDir } = await legacy({ general: { instructions: '先说结论', skills: [] } })
  await settle(store)
  const after = await stored(dataDir)
  const calls = audit.append.mock.calls.length
  expect(await settle(store)).toBeUndefined()
  expect(audit.append.mock.calls.length).toBe(calls)
  expect(await stored(dataDir)).toEqual(after)
  expect(store.general()).toMatchObject({ revision: 2 })
})

test('a settle whose audit fails leaves the version 3 record, and the next start keeps it', async () => {
  const { store, audit, dataDir, open: reopen } = await legacy({ general: { instructions: '先说结论', skills: [] } })
  audit.append.mockRejectedValueOnce(new Error('audit down'))
  await expect(settle(store)).rejects.toThrow('audit down')
  expect(store.general()).toBeUndefined()
  expect(store.needsGeneralMigration()).toBe(true)
  expect((await stored(dataDir)).pendingGeneral).toMatchObject({ id: GENERAL_AGENT_ID, instructions: '先说结论' })
  await store.close()
  stores.splice(stores.indexOf(store), 1)
  const again = await reopen()
  expect(again.needsGeneralMigration()).toBe(true)
  expect(await settle(again)).toEqual({ kept: true })
  expect(again.general()).toMatchObject({ id: GENERAL_AGENT_ID, instructions: '先说结论' })
})

test('a file it cannot read is left exactly as it was', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'latch-general-migration-'))
  roots.push(dataDir)
  await writeLegacyAgents(dataDir, '{"version":3,"general":{"id":"general"},"agents":"not an array"}')
  const text = await readFile(join(dataDir, 'agents/custom.json'), 'utf8')
  await expect(CustomAgents.open({ dataDir, audit: { append: vi.fn(async () => undefined as never) } })).rejects.toMatchObject({
    code: 'agent-journal-invalid',
  })
  expect(await readFile(join(dataDir, 'agents/custom.json'), 'utf8')).toBe(text)
})

/* A schedule 通用 owned: it is written down as its own, and the grant made under what 通用 was moves with it. */

/** The hash version 3 made of 通用's definition, transcribed from that version rather than taken from the Host. */
const v3Definition = (input: { instructions: string; skills: string[] | null; memories?: string[]; model?: ModelRef }) =>
  digest({
    instructions: input.instructions,
    skills: input.skills,
    memories: input.memories ?? [],
    ...(input.model ? { model: input.model } : {}),
  })
/** A run's basis as `AgentPlans.automation` and `Automations` build it, with this fixture's plan inputs. */
const planBasis = (definition: string) =>
  digest({
    definition,
    harnessId: 'standard',
    mode: 'agent',
    model: MODEL,
    tools: null,
    revisions: ['standard-harness', 'p'],
    environment: null,
  })
const rowBasis = (owner: string | null, definition: string) =>
  digest({ customAgentId: owner, projectId: null, prompt: 'SAVED PROMPT', plan: planBasis(definition) })

const AUTOMATION_ID = 'auto_00000000-0000-4000-8000-000000000001'
function scheduleRow(overrides: { customAgentId?: string; basis: string }) {
  return {
    automation: {
      id: AUTOMATION_ID,
      name: 'Run it',
      ...(overrides.customAgentId ? { customAgentId: overrides.customAgentId } : {}),
      prompt: 'SAVED PROMPT',
      schedule: { kind: 'daily', time: '09:00' },
      notify: false,
      revision: 1,
      enabled: true,
      state: 'ready',
      nextRunAt: '2026-12-06T09:00:00.000Z',
      createdAt: AT,
      updatedAt: AT,
    },
    grant: { deviceId: 'dev_owner', basis: overrides.basis, persistent: true },
    runs: [],
  }
}

/** The Host's own startup order over real records: the file upgrade, then `settleGeneral`, then the schedules. */
async function migrateWithSchedules(file: LegacyAgentsFile, row: ReturnType<typeof scheduleRow>) {
  const { dataDir, store, audit } = await legacy(file)
  await writeFile(join(dataDir, 'automations.json'), JSON.stringify({ version: 1, rows: [row], results: [], receipts: {} }), {
    mode: 0o600,
  })
  const harnesses: Record<string, HarnessInfo> = {
    standard: { ...testHarness('standard', { kind: 'builtin', label: 'Latch 内置' }), agentContext: 'private' },
  }
  const plans = new AgentPlans({
    agents: store,
    harness: id => harnesses[id],
    plugins: () => [],
    skills: () => [],
    skillBodies: () => [],
    defaultModel: () => MODEL,
    modelAvailable: () => true,
    providerOwner: id => id,
    revisions: ids => ({ revisions: {}, hashed: ids, persistent: true }),
    projectUsable: () => true,
    projectModel: () => undefined,
    automationAllowed: () => true,
    environment: () => null,
  })
  const automations = await Automations.open({
    dataDir,
    audit,
    now: () => Date.parse('2026-12-05T08:00:00Z'),
    timeZone: () => 'UTC',
    plan: (config, trigger) => plans.automation(config, trigger),
    authorize: () => {},
    start: async () => ({ sessionId: 's-run' }),
    detail: async () => ({ summary: { id: 's-run', status: 'idle' } }) as never,
    cancel: async () => {},
    approvalTtlMs: () => 3_600_000,
    changed: () => {},
    hold: () => store.needsGeneralMigration(),
  })
  services.push(automations)
  await settle(store, { referenced: automations.list().some(item => item.customAgentId === undefined) })
  await store.finishGeneralSchedules(hashes =>
    automations.adoptGeneralSchedules(hashes, (definition, definitionHash) => plans.automation(definition, 'schedule', definitionHash), {
      listener: 'host',
      via: 'startup',
    }),
  )
  return { dataDir, store, audit, plans, automations }
}

test('writes 通用 into the schedule it owned and keeps that schedule running', async () => {
  const file: LegacyAgentsFile = {
    general: { instructions: '先说结论', skills: [], model: MODEL },
    memories: { general: [memory] },
  }
  const before = v3Definition({ instructions: '先说结论', skills: [], memories: [memory.content], model: MODEL })
  const { store, automations, plans, dataDir } = await migrateWithSchedules(file, scheduleRow({ basis: rowBasis(null, before) }))
  const config = { customAgentId: GENERAL_AGENT_ID, name: 'Run it', prompt: 'SAVED PROMPT', notify: false } as never
  const row = automations.get(AUTOMATION_ID)
  expect(row).toMatchObject({ customAgentId: GENERAL_AGENT_ID, enabled: true, state: 'ready' })
  expect(row.pause).toBeUndefined()
  // Its grant now names the same definition under 通用's new shape, so the next check does not pause it.
  const plan = plans.automation(config, 'schedule')
  const saved = JSON.parse(await readFile(join(dataDir, 'automations.json'), 'utf8')) as { rows: Array<{ grant: { basis: string } }> }
  expect(saved.rows[0]!.grant.basis).toBe(rowBasis(GENERAL_AGENT_ID, store.definitionHash(GENERAL_AGENT_ID)))
  void plan
  expect(plan.basis).toBe(planBasis(store.definitionHash(GENERAL_AGENT_ID)))
  await automations.tick()
  expect(automations.get(AUTOMATION_ID).pause).toBeUndefined()
  expect((await stored(dataDir)).pendingGeneralSchedules).toBeUndefined()
})

test('a schedule whose basis had already drifted keeps it and pauses as it would have', async () => {
  const file: LegacyAgentsFile = { general: { instructions: '先说结论', skills: [], model: MODEL } }
  const drifted = rowBasis(null, v3Definition({ instructions: '别的', skills: [], model: MODEL }))
  const { automations, dataDir } = await migrateWithSchedules(file, scheduleRow({ basis: drifted }))
  expect(automations.get(AUTOMATION_ID)).toMatchObject({ customAgentId: GENERAL_AGENT_ID })
  const saved = JSON.parse(await readFile(join(dataDir, 'automations.json'), 'utf8')) as { rows: Array<{ grant: { basis: string } }> }
  expect(saved.rows[0]!.grant.basis).toBe(drifted)
  await automations.tick()
  expect(automations.get(AUTOMATION_ID)).toMatchObject({ state: 'paused', pause: { reason: 'definition-changed' } })
})

test('a schedule already naming 通用 is left alone, and the migration can run twice', async () => {
  const file: LegacyAgentsFile = { general: { instructions: '先说结论', skills: [], model: MODEL } }
  const before = v3Definition({ instructions: '先说结论', skills: [], model: MODEL })
  const { store, automations, dataDir } = await migrateWithSchedules(
    file,
    scheduleRow({ customAgentId: GENERAL_AGENT_ID, basis: rowBasis(GENERAL_AGENT_ID, before) }),
  )
  expect(automations.get(AUTOMATION_ID)).toMatchObject({ customAgentId: GENERAL_AGENT_ID, state: 'ready' })
  const after = JSON.parse(await readFile(join(dataDir, 'automations.json'), 'utf8')) as unknown
  expect(await settle(store)).toBeUndefined()
  await store.finishGeneralSchedules(async () => {
    throw new Error('nothing left to adopt')
  })
  expect(JSON.parse(await readFile(join(dataDir, 'automations.json'), 'utf8'))).toEqual(after)
})

test('a new schedule must name an Agent', async () => {
  const { automations } = await migrateWithSchedules(
    { general: { instructions: '先说结论', skills: [], model: MODEL } },
    scheduleRow({ basis: rowBasis(null, v3Definition({ instructions: '先说结论', skills: [], model: MODEL })) }),
  )
  await expect(
    automations.create(
      { requestId: randomUUID(), name: '新的', prompt: '做事', schedule: { kind: 'daily', time: '09:00' }, notify: false } as never,
      actor,
    ),
  ).rejects.toMatchObject({ code: 'automation-agent-required' })
})

/* Through the Host: what a device sees in a new data directory, and in one an earlier version left behind. */

test('a Host on a new data directory offers no 通用 at all', async () => {
  const host = await startTestHost()
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  const list = await owner.json<CustomAgentList>('custom-agents')
  expect(list.agents).toEqual([])
  expect(list.general).toBeUndefined()
  expect((await owner.request('custom-agents/general')).status).toBe(404)
  const patch = await owner.request('custom-agents/general', {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: 1, instructions: '先说结论' },
  })
  expect(patch.status).toBe(404)
  expect(await patch.json()).toMatchObject({ error: 'agent-not-found' })
  const schedule = await owner.request('automations', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: '每日',
      prompt: '做事',
      schedule: { kind: 'daily', time: '09:00' },
      notify: false,
      model: { providerId: 'demo', model: 'demo' },
    },
  })
  expect(schedule.status).toBe(400)
  expect(await schedule.json()).toMatchObject({ error: 'automation-agent-required' })
})

test('a Host on a data directory with a used 通用 keeps it as an ordinary Agent, with its memories', async () => {
  const host = await startTestHost({
    seed: seedLegacyAgents({ general: { instructions: '先说结论', skills: [] }, memories: { general: [memory] } }),
  })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  const list = await owner.json<CustomAgentList>('custom-agents')
  expect(list.general).toMatchObject({ id: GENERAL_AGENT_ID, name: '通用', memoryCount: 1 })
  expect(list.agents).toEqual([])
  const detail = await owner.json<{ agent: { instructions: string }; memories: Array<{ content: string }> }>('custom-agents/general')
  expect(detail.memories.map(row => row.content)).toEqual([memory.content])
  // The same path as any other Agent: renamed here, deleted the same way.
  const renamed = await owner.json<{ name: string; revision: number }>('custom-agents/general', {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: 2, name: '老助手' },
  })
  expect(renamed).toMatchObject({ name: '老助手', revision: 3 })
  expect((await owner.request('custom-agents/general', { method: 'DELETE', body: { requestId: randomUUID() } })).status).toBe(200)
  expect((await owner.json<CustomAgentList>('custom-agents')).general).toBeUndefined()
})

test('a Host expands a 通用 that named no skills to the ones it has enabled now', async () => {
  // Version 3 left `skills` out to mean 「every enabled skill」: the Host reads its own enabled list for the kept record.
  const extra: HarnessPlugin = {
    id: 'migration-skills',
    name: 'extra',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerSkill({ id: 'kept', name: '留下', description: '', content: 'KEPT BODY' })
    },
  }
  const host = await startTestHost({ plugins: [extra], seed: seedLegacyAgents({ general: { instructions: '先说结论' } }) })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  const enabled = host.host.registry.skills().map(skill => skill.id)
  expect(enabled).toContain('migration-skills:kept')
  const detail = await owner.json<{ agent: { skills: string[] } }>('custom-agents/general')
  expect(detail.agent.skills).toEqual(enabled)
})

test('a Host on a data directory with a blank 通用 starts empty', async () => {
  const host = await startTestHost({ seed: seedLegacyAgents({ general: null }) })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  expect((await owner.json<CustomAgentList>('custom-agents')).general).toBeUndefined()
  expect(await stored(host.dataDir)).not.toHaveProperty('general')
})

test('a Host writes 通用 into a schedule that named no Agent', async () => {
  const row = scheduleRow({ basis: rowBasis(null, v3Definition({ instructions: '先说结论', skills: [], model: MODEL })) })
  row.automation.enabled = false
  row.automation.state = 'off' as never
  const host = await startTestHost({
    seed: async setup => {
      await writeLegacyAgents(setup.dataDir, { general: { instructions: '先说结论', skills: [] } })
      await writeFile(join(setup.dataDir, 'automations.json'), JSON.stringify({ version: 1, rows: [row], results: [], receipts: {} }), {
        mode: 0o600,
      })
    },
  })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  const list = await owner.json<{ automations: Array<{ id: string; customAgentId?: string }> }>('automations')
  expect(list.automations).toHaveLength(1)
  expect(list.automations[0]).toMatchObject({ id: AUTOMATION_ID, customAgentId: GENERAL_AGENT_ID })
})

test('the version 2 upgrade reaches version 4 and keeps what was in 通用', async () => {
  const { store, dataDir } = await legacy({
    version: 2,
    general: { instructions: '先说结论', skills: [], engineOptions: { '~mode': 'ask' } },
  })
  expect(store.needsGeneralMigration()).toBe(true)
  expect(await settle(store)).toEqual({ kept: true })
  expect(store.general()).toMatchObject({ id: GENERAL_AGENT_ID, instructions: '先说结论' })
  expect(await stored(dataDir)).toMatchObject({ version: 4 })
})

test('the file the upgrade wrote is read again without another upgrade', async () => {
  const { store, dataDir, open: reopen } = await legacy({ general: { instructions: '先说结论', skills: [] } })
  await settle(store)
  await store.finishGeneralSchedules(async () => {})
  const after = await stored(dataDir)
  await store.close()
  stores.splice(stores.indexOf(store), 1)
  const again = await reopen()
  expect(again.general()).toMatchObject({ id: GENERAL_AGENT_ID })
  expect(again.needsGeneralMigration()).toBe(false)
  expect(await stored(dataDir)).toEqual(after)
})

test('the migration writes only IDs, hashes and enums to the audit', async () => {
  const { store, audit } = await legacy({ general: { instructions: 'PRIVATE RULES', skills: [] }, memories: { general: [memory] } })
  await settle(store)
  const text = JSON.stringify(audit.append.mock.calls)
  expect(text).not.toContain('PRIVATE RULES')
  expect(text).not.toContain(memory.content)
  expect(audit.append.mock.calls.at(-1)?.[0]).toMatchObject({
    action: 'agent.changed',
    actor: startup,
    target: GENERAL_AGENT_ID,
    detail: { kind: 'general', operation: 'update', customAgentId: GENERAL_AGENT_ID },
  })
  const detail = audit.append.mock.calls.at(-1)![0].detail as unknown as { before: string; after: string }
  expect(detail.before).toMatch(/^[a-f0-9]{64}$/u)
  expect(detail.after).toMatch(/^[a-f0-9]{64}$/u)
  expect(detail.before).not.toBe(detail.after)
})

test('a legacy file that also holds Agents keeps both, and 通用 stays outside the list', async () => {
  const agent = {
    id: 'agt_00000000-0000-4000-8000-000000000099',
    name: '代码审阅',
    description: '',
    harnessId: 'standard',
    mode: 'agent',
    instructions: '不改代码',
    skills: [],
    avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' },
    revision: 1,
    createdAt: AT,
    updatedAt: AT,
  }
  const { store } = await legacy({ agents: [agent], general: { instructions: '先说结论', skills: [] } })
  await settle(store)
  expect(store.list().map(row => row.id)).toEqual([agent.id])
  expect(store.general()).toMatchObject({ id: GENERAL_AGENT_ID })
  expect(legacyAgentsFile().version).toBe(3)
})
