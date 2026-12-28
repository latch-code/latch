import { mkdir, mkdtemp, readFile, rename, rm, open, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { canonicalJson, setKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import {
  AGENT_HUES,
  DEFAULT_MATRIX_ICONS,
  GENERAL_AGENT_ID,
  type CustomAgentCreate,
  type CustomAgentPatch,
  type HarnessInfo,
} from '@latch-code/protocol'
import { testHarness, writeLegacyAgents, type LegacyAgentsFile } from '@latch-code/testkit'
import type { AuditLog } from '../src/audit.ts'
import {
  avatarFor,
  CustomAgents,
  dispatchPreferencesSchema,
  FIRST_REPLY_GUIDANCE,
  firstTurnBrief,
  privateInstructions,
  type AgentActor,
} from '../src/custom-agents.ts'

type AuditEvent = Parameters<AuditLog['append']>[0]
const roots: string[] = []
const stores: CustomAgents[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
const actor: AgentActor = { actor: { deviceId: 'dev_owner', listener: 'unix' }, authorize: () => {} }
/** A data directory an earlier version wrote, with a 通用 that was used; the Host keeps it as an ordinary Agent. */
const LEGACY: LegacyAgentsFile = { general: { instructions: '', skills: [], home: 'helpers/general' } }
/** What the Host does at startup: the 通用 of version 3 becomes an ordinary Agent with revision 2. */
const keepGeneral = (store: CustomAgents) =>
  store.settleGeneral({ name: '通用', skills: [], referenced: true, actor: { listener: 'host', via: 'startup' } })
const definition = () => ({
  requestId: randomUUID(),
  name: '代码审阅',
  description: '只报真实的问题',
  harnessId: 'standard',
  mode: 'agent' as const,
  instructions: '不改代码',
  skills: [],
})
async function fixture(options: Partial<Parameters<typeof CustomAgents.open>[0]> = {}, legacy?: LegacyAgentsFile) {
  const dataDir = await mkdtemp(join(tmpdir(), 'latch-custom-agents-'))
  roots.push(dataDir)
  if (legacy) await writeLegacyAgents(dataDir, legacy)
  const audit = { append: vi.fn(async (_record: AuditEvent) => undefined as never) }
  const open = () => CustomAgents.open({ dataDir, audit, now: () => Date.parse('2026-11-01T00:00:00Z'), ...options })
  const store = await open()
  stores.push(store)
  return { dataDir, audit, store, open }
}

test('keeps agents and memories private on disk and audits ids and hashes only', async () => {
  const { dataDir, audit, store, open: reopen } = await fixture()
  const created = (await store.create(definition(), actor)).value
  expect(created.id).toMatch(/^agt_/u)
  expect(created.avatar).toEqual({ kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'ink', icon: 'cat', tone: 'spark' })
  const memory = (await store.createMemory(created.id, { requestId: randomUUID(), content: 'SECRET MEMORY' }, actor)).value
  store.list()[0]!.name = 'Changed in the returned copy'
  store.memories(created.id)[0]!.content = 'Changed in the returned copy'
  expect(store.notificationSettings()[0]?.name).toBe(created.name)
  expect(store.memories(created.id)).toEqual([memory])
  expect((await stat(join(dataDir, 'agents'))).mode & 0o777).toBe(0o700)
  expect((await stat(join(dataDir, 'agents/custom.json'))).mode & 0o777).toBe(0o600)
  const details = JSON.stringify(audit.append.mock.calls)
  expect(details).not.toContain('SECRET MEMORY')
  expect(details).not.toContain('代码审阅')
  await store.close()
  const again = await reopen()
  stores.push(again)
  expect(again.memories(created.id)).toEqual([memory])
  expect(again.get(created.id).instructions).toBe('不改代码')
})

test('a retry is answered by its receipt, and a request cannot be reused for something else', async () => {
  const { store, audit } = await fixture()
  const request = definition()
  const first = (await store.create(request, actor)).value
  const count = audit.append.mock.calls.length
  expect((await store.create(request, actor)).value.id).toBe(first.id)
  expect(audit.append.mock.calls.length).toBe(count)
  expect(store.list()).toHaveLength(1)
  await expect(store.create({ ...request, name: '别的' }, actor)).rejects.toMatchObject({ code: 'request-conflict' })
})

test('an unknown write stays one record and blocks other work until it is retried', async () => {
  let fail = true
  const { store, dataDir } = await fixture({
    atomicFs: {
      open,
      async rename(from: string, to: string) {
        await rename(from, to)
        if (fail) throw new Error('fsync fault')
      },
    },
  })
  const request = definition()
  await expect(store.create(request, actor)).rejects.toMatchObject({ code: 'agent-write-unknown' })
  expect(store.isDeleted('agt_00000000-0000-4000-8000-000000000000')).toBe(false)
  await expect(store.create(definition(), actor)).rejects.toMatchObject({ code: 'agent-write-unknown' })
  fail = false
  const created = (await store.create(request, actor)).value
  expect(store.list().map(agent => agent.id)).toEqual([created.id])
  expect(store.isDeleted(created.id)).toBe(false)
  expect(store.isDeleted('agt_00000000-0000-4000-8000-000000000000')).toBe(true)
  expect(await readFile(join(dataDir, 'agents/custom.json'), 'utf8')).toContain(created.id)
})

test('an unknown write finishes by itself, so reads do not wait for someone to retry that request', async () => {
  let fail = true
  const { store } = await fixture({
    atomicFs: {
      open,
      async rename(from: string, to: string) {
        await rename(from, to)
        if (fail) throw new Error('fsync fault')
      },
    },
  })
  await expect(store.create(definition(), actor)).rejects.toMatchObject({ code: 'agent-write-unknown' })
  expect(store.hasPending()).toBe(true)
  expect(() => store.general()).toThrow('修改结果尚未确认')
  fail = false
  await vi.waitFor(() => expect(store.hasPending()).toBe(false), { timeout: 4000, interval: 50 })
  expect(store.list()).toHaveLength(1)
  expect(store.general()).toBeUndefined()
})

test('patches by revision, clears optional fields with null, and refuses a stale edit', async () => {
  const { store } = await fixture()
  const created = (await store.create({ ...definition(), model: { providerId: 'p', model: 'm' }, tools: ['files'] }, actor)).value
  const patched = (
    await store.patch(created.id, { requestId: randomUUID(), baseRevision: 1, model: null, tools: null, name: '新名字' }, actor)
  ).value
  expect(patched).toMatchObject({ revision: 2, name: '新名字', instructions: '不改代码' })
  expect(patched).not.toHaveProperty('model')
  expect(patched).not.toHaveProperty('tools')
  await expect(store.patch(created.id, { requestId: randomUUID(), baseRevision: 1, name: '旧' }, actor)).rejects.toMatchObject({
    code: 'agent-changed',
  })
})

test('the definition hash follows what a run receives, not its name', async () => {
  const { store } = await fixture()
  const { id } = (await store.create(definition(), actor)).value
  const hash = store.definitionHash(id)
  await store.patch(id, { requestId: randomUUID(), baseRevision: 1, name: '改名' }, actor)
  expect(store.definitionHash(id)).toBe(hash)
  await store.patch(id, { requestId: randomUUID(), baseRevision: 2, instructions: '改指令' }, actor)
  const edited = store.definitionHash(id)
  expect(edited).not.toBe(hash)
  await store.createMemory(id, { requestId: randomUUID(), content: '一条记忆' }, actor)
  expect(store.definitionHash(id)).not.toBe(edited)
})

test('relabeling a memory refreshes the roster stamp without changing the scheduled order or grant', async () => {
  let now = Date.parse('2026-11-01T00:00:00Z')
  const { store } = await fixture({ now: () => now })
  const { id } = (await store.create(definition(), actor)).value
  const item = (await store.createMemory(id, { requestId: randomUUID(), content: '先说结论' }, actor)).value
  const before = store.memorySummary(id)
  expect(before.memoryCount).toBe(1)
  const grant = store.definitionHash(id)
  now += 5000
  const labeled = (
    await store.patchMemory(id, item.id, { requestId: randomUUID(), baseRevision: item.revision, category: 'preference' }, actor)
  ).value
  expect(labeled.updatedAt).toBe(item.updatedAt)
  expect(store.definitionHash(id)).toBe(grant)
  const after = store.memorySummary(id)
  expect(after.memoryStamp).not.toBe(before.memoryStamp)
  expect(store.memorySummary(id)).toEqual(after)
  await store.patchMemory(id, item.id, { requestId: randomUUID(), baseRevision: labeled.revision, pinned: true }, actor)
  expect(store.definitionHash(id)).not.toBe(grant)
})

test('notifications and keep-awake are stored per Agent, audited, outside the definition hash, and cleared back to the default', async () => {
  const { store, audit } = await fixture()
  const { id } = (await store.create(definition(), actor)).value
  const hash = store.definitionHash(id)
  const calls = audit.append.mock.calls.length
  const first = await store.patch(
    id,
    {
      requestId: randomUUID(),
      baseRevision: 1,
      notifications: { completed: false, failed: true, waiting: false },
      keepAwakeForSchedules: true,
    },
    actor,
  )
  expect(first.value).toMatchObject({
    revision: 2,
    notifications: { completed: false, failed: true, waiting: false },
    keepAwakeForSchedules: true,
  })
  expect(audit.append.mock.calls.length).toBe(calls + 1)
  expect(store.definitionHash(id)).toBe(hash)
  const second = await store.patch(
    id,
    { requestId: randomUUID(), baseRevision: 2, notifications: null, keepAwakeForSchedules: false },
    actor,
  )
  expect(second.value).not.toHaveProperty('notifications')
  expect(second.value).not.toHaveProperty('keepAwakeForSchedules')
  await expect(store.patch(id, { requestId: randomUUID(), baseRevision: 1, keepAwakeForSchedules: true }, actor)).rejects.toMatchObject({
    code: 'agent-changed',
  })
  expect(() => store.patch(id, { requestId: randomUUID(), baseRevision: 3, notifications: { completed: true } } as never, actor)).toThrow()
})

test('a start keeps its first selection even if the agent changes since', async () => {
  const { store } = await fixture()
  const { id } = (await store.create(definition(), actor)).value
  const rid = randomUUID()
  const first = await store.reserveStart(id, rid, () => ({ harnessId: 'standard', mode: 'agent' }), actor)
  await store.patch(id, { requestId: randomUUID(), baseRevision: 1, mode: 'chat' }, actor)
  expect(await store.reserveStart(id, rid, () => ({ harnessId: 'standard', mode: 'chat' }), actor)).toEqual(first)
  const other = (await store.create(definition(), actor)).value
  await expect(store.reserveStart(other.id, rid, () => ({ harnessId: 'standard', mode: 'agent' }), actor)).rejects.toMatchObject({
    code: 'request-conflict',
  })
})

test('changing only a foreground default leaves the schedule grant with its owner', async () => {
  const { store } = await fixture()
  const { id } = (await store.create(definition(), actor)).value
  const before = store.definitionHash(id)
  await store.patch(id, { requestId: randomUUID(), baseRevision: 1, engineOptions: { mode: 'never' } }, actor)
  expect(store.definitionHash(id)).toBe(before)
  await store.patch(id, { requestId: randomUUID(), baseRevision: 2, engineOptions: { mode: 'plan' } }, actor)
  expect(store.definitionHash(id)).not.toBe(before)
})

test('keeps the start configuration through definition changes and a restart', async () => {
  const { store, open: reopen } = await fixture()
  const model = { providerId: 'service', model: 'model', effort: 'high' }
  const { id } = (await store.create({ ...definition(), model, engineOptions: { model: 'large', effort: 'high' } }, actor)).value
  const rid = randomUUID()
  const config = [
    { configId: 'model', value: 'large' },
    { configId: 'effort', value: 'high' },
  ]
  const first = await store.reserveStart(id, rid, () => ({ harnessId: 'standard', mode: 'agent', config }), actor)
  const before = store.definitionHash(id)
  await store.patch(id, { requestId: randomUUID(), baseRevision: 1, engineOptions: { model: 'small' } }, actor)
  expect(store.definitionHash(id)).not.toBe(before)
  await store.close()
  const again = await reopen()
  stores.push(again)
  expect(again.get(id).model).toEqual(model)
  expect(again.recordedStart(id, actor.actor.deviceId!, rid)).toEqual(first)
  expect(await again.reserveStart(id, rid, () => ({ harnessId: 'standard', mode: 'agent', config: [] }), actor)).toEqual({
    harnessId: 'standard',
    mode: 'agent',
    config,
  })
})

test('records only a matching Host-allocated home, audits before publication and keeps it on restart', async () => {
  const { store, audit, open: reopen } = await fixture()
  const { id } = (await store.create(definition(), actor)).value
  await expect(store.recordHome(id, 'helpers/general', actor)).rejects.toMatchObject({ code: 'helper-home-unavailable' })
  audit.append.mockRejectedValueOnce(new Error('audit unavailable'))
  await expect(store.recordHome(id, `helpers/${id}`, actor)).rejects.toThrow('audit unavailable')
  expect(store.get(id).home).toBeUndefined()
  await store.recordHome(id, `helpers/${id}`, actor)
  const count = audit.append.mock.calls.length
  await store.recordHome(id, `helpers/${id}`, actor)
  expect(audit.append.mock.calls).toHaveLength(count)
  expect(JSON.stringify(audit.append.mock.calls)).not.toContain(`helpers/${id}`)
  await store.close()
  const again = await reopen()
  stores.push(again)
  expect(again.get(id).home).toBe(`helpers/${id}`)
})

test('a failed switch cannot release the next queued switch on the same chat', async () => {
  const { store } = await fixture()
  const { id } = (await store.create(definition(), actor)).value
  const start = { deviceId: actor.actor.deviceId, requestId: randomUUID(), hash: '1'.repeat(64) }
  await store.reserveChat(id, start, actor.authorize)
  await store.settleChat(id, start, 'first')
  const patch = (prepare: () => Promise<never>) =>
    store.patch(id, { requestId: randomUUID(), baseRevision: 1, harnessId: 'codex', switchHarness: true }, actor, undefined, prepare)
  const failed = patch(async () => {
    throw new Error('invalid target')
  })
  const refused = expect(failed).rejects.toThrow('invalid target')
  const queued = patch(async () => {
    await refused
    expect(store.isSwitching('first')).toBe(true)
    throw new Error('cancelled')
  })
  await expect(queued).rejects.toThrow('cancelled')
  expect(store.isSwitching('first')).toBe(false)
})

test('switching a personal Agent is atomic, retains skill evidence, and restores pending context after a refused start', async () => {
  const retired = vi.fn()
  const { store, audit, open } = await fixture({ chatRetired: retired })
  const skill = { id: randomUUID(), name: '周报', description: '周五', content: '列出变动' }
  const { id } = (
    await store.create(
      { ...definition(), ownSkills: [skill], tools: ['agent-provider'], model: { providerId: 'old', model: 'old' } },
      actor,
    )
  ).value
  const first = { deviceId: actor.actor.deviceId, requestId: randomUUID(), hash: '1'.repeat(64) }
  const target = testHarness('codex', { kind: 'agent', label: 'Codex' })
  target.permission = {
    approvals: 'prompts',
    readback: 'mode',
    modes: ['read', 'ask', 'full'],
    startMode: 'full',
    modeTiers: { read: { tier: 'plan', line: '' }, ask: { tier: 'ask', line: '' }, full: { tier: 'never', line: '' } },
  }
  const prepare = vi.fn(async () => target)
  const body = { requestId: randomUUID(), baseRevision: 1, harnessId: 'codex', switchHarness: true as const }
  const switchAgent = () => store.patch(id, body, actor, undefined, prepare)
  await store.reserveChat(id, first, actor.authorize)
  await expect(switchAgent()).rejects.toMatchObject({ code: 'agent-chat-starting' })
  expect(prepare).not.toHaveBeenCalled()
  await store.settleChat(id, first, 'first')
  await store.skillUse(
    { owner: id, name: skill.name, sessionId: 'first', runId: 'r', messageId: 'm', bindings: store.skillBindings(id)! },
    'apply',
    actor,
  )
  const uses = store.sessionSkillUses(id, 'first')
  expect(uses).toHaveLength(1)
  audit.append.mockRejectedValueOnce(new Error('audit unavailable'))
  await expect(switchAgent()).rejects.toThrow('audit unavailable')
  expect(store.chats()[id]).toMatchObject({ state: 'ready', sessionId: 'first' })
  expect(store.isSwitching('first')).toBe(false)
  expect(retired).not.toHaveBeenCalled()
  audit.append.mockResolvedValueOnce(undefined as never).mockRejectedValueOnce(new Error('second audit failed'))
  await expect(switchAgent()).rejects.toThrow('second audit failed')
  expect(audit.append.mock.calls.slice(-3).map(([event]) => event.action)).toEqual([
    'agent.chat.retired',
    'agent.changed',
    'agent.chat.restored',
  ])
  expect(store.chats()[id]).toMatchObject({ state: 'ready', sessionId: 'first' })
  expect(retired).not.toHaveBeenCalled()
  expect(store.get(id).revision).toBe(1)
  await switchAgent()
  await switchAgent()
  expect(retired).toHaveBeenCalledTimes(1)
  expect(audit.append.mock.calls.slice(-2).map(([event]) => event.action)).toEqual(['agent.chat.retired', 'agent.changed'])
  const saved = store.get(id)
  expect(saved).toMatchObject({
    id,
    revision: 2,
    harnessId: 'codex',
    tools: ['agent-provider'],
    ownSkills: [skill],
    engineOptions: { '~mode': 'ask' },
  })
  expect(saved.model).toBeUndefined()
  expect(store.sessionSkillUses(id, 'first')).toEqual(uses)
  expect(store.sessionSkillUses(id, 'not-this-chat')).toEqual([])
  const next = { ...first, requestId: randomUUID() }
  await store.reserveChat(id, next, actor.authorize)
  expect(store.pendingContext(id, next.deviceId, next.requestId)).toBe('first')
  expect(store.pendingContext(id, 'another-device', next.requestId)).toBeUndefined()
  await store.settleChat(id, next, undefined)
  const reopened = await open()
  stores.push(reopened)
  expect(reopened.chats()[id]).toMatchObject({ state: 'empty', carryContextFrom: 'first', history: [{ sessionId: 'first' }] })
  expect(reopened.sessionSkillUses(id, 'first')).toEqual(uses)
})

test('the Host bounds the switch timeline and keeps a discarded context discarded across consecutive empty switches', async () => {
  const { store } = await fixture({}, LEGACY)
  await keepGeneral(store)
  const id = GENERAL_AGENT_ID
  await store.migrateChats([], actor.authorize)
  const patch = async (harnessId: string) => {
    const target = testHarness(harnessId, { kind: 'agent', label: harnessId })
    await store.patch(
      id,
      { requestId: randomUUID(), baseRevision: store.record(id).revision, harnessId, switchHarness: true },
      actor,
      undefined,
      async () => target,
    )
  }
  for (let i = 0; i < 8; i++) {
    const start = { deviceId: actor.actor.deviceId, requestId: randomUUID(), hash: '2'.repeat(64) }
    await store.reserveChat(id, start, actor.authorize)
    await store.settleChat(id, start, 'segment' + i)
    await patch('next' + i)
  }
  await store.patch(id, { requestId: randomUUID(), baseRevision: store.record(id).revision, clearCarryContext: true }, actor)
  await patch('last')
  const slot = store.chats()[id]!
  expect(slot.history?.map(row => row.sessionId)).toEqual(['segment2', 'segment3', 'segment4', 'segment5', 'segment6', 'segment7'])
  expect(slot.history?.at(-1)?.toHarnessId).toBe('last')
  expect(store.isRetired(id, 'segment0')).toBe(true)
  expect(slot).not.toHaveProperty('carryContextFrom')
  await store.patch(
    id,
    { requestId: randomUUID(), baseRevision: store.record(id).revision, model: { providerId: 'service', model: 'updated' } },
    actor,
  )
  expect(store.chat(id)?.history?.at(-1)).toMatchObject({ toHarnessId: 'last', toModelLabel: 'updated' })
  expect(store.chat(id)).not.toHaveProperty('carryContextFrom')
  await store.reserveChat(id, { deviceId: actor.actor.deviceId, requestId: randomUUID(), hash: '4'.repeat(64) }, actor.authorize)
  expect(store.isRetired(id, 'segment0')).toBe(true)
})

test('a patch without switch confirmation refuses another engine, accepts its own and replays from the receipt', async () => {
  const { store, audit } = await fixture()
  const { id } = (await store.create(definition(), actor)).value
  const calls = audit.append.mock.calls.length
  await expect(store.patch(id, { requestId: randomUUID(), baseRevision: 1, harnessId: 'codex' }, actor)).rejects.toMatchObject({
    status: 409,
    code: 'agent-harness-fixed',
  })
  // Refused before anything is written or audited.
  expect(audit.append.mock.calls.length).toBe(calls)
  expect(store.get(id)).toMatchObject({ harnessId: 'standard', revision: 1 })
  // Naming its own Harness again changes nothing about it, as any other field may be sent unchanged.
  const same = { requestId: randomUUID(), baseRevision: 1, harnessId: 'standard', name: '审阅' }
  const renamed = await store.patch(id, same, actor)
  expect(renamed.value).toMatchObject({ harnessId: 'standard', name: '审阅', revision: 2 })
  expect((await store.patch(id, same, actor)).value.revision).toBe(2)
})

test('only shared-store accounts can change without confirming a switch', async () => {
  const { store, audit } = await fixture({
    canSwitchAccount: (from, to) => from === 'codex' && to === 'codex-shared',
  })
  const { id } = (await store.create({ ...definition(), harnessId: 'codex' }, actor)).value
  const hashBefore = store.definitionHash(id)
  const calls = audit.append.mock.calls.length
  await expect(store.patch(id, { requestId: randomUUID(), baseRevision: 1, harnessId: 'codex-separate' }, actor)).rejects.toMatchObject({
    status: 409,
    code: 'agent-harness-fixed',
  })
  expect(audit.append.mock.calls.length).toBe(calls)
  const moved = await store.patch(id, { requestId: randomUUID(), baseRevision: 1, harnessId: 'codex-shared' }, actor)
  expect(moved.value).toMatchObject({ harnessId: 'codex-shared', revision: 2 })
  expect(store.definitionHash(id)).not.toBe(hashBefore)
  expect(audit.append.mock.calls.length).toBeGreaterThan(calls)
})

test('a new Agent takes the face chosen while creating it, and the Host assigns one otherwise', async () => {
  const { store } = await fixture()
  const face = { kind: 'face' as const, bracket: 'angle' as const, eyes: 'oval' as const, hue: 'moss' as const }
  expect((await store.create({ ...definition(), avatar: face }, actor)).value.avatar).toEqual(face)
  expect((await store.create(definition(), actor)).value.avatar).toEqual({
    kind: 'matrix',
    bracket: 'round',
    eyes: 'dot',
    hue: 'ink',
    icon: 'cat',
    tone: 'spark',
  })
  expect(() => store.create({ ...definition(), avatar: { ...face, hue: 'red' } } as never, actor)).toThrow()
})

test('a 通用 kept from an earlier version takes instructions, skills and memories as any Agent does', async () => {
  const { store } = await fixture({}, LEGACY)
  expect(store.isDeleted(GENERAL_AGENT_ID)).toBe(false)
  await keepGeneral(store)
  expect(store.isDeleted(GENERAL_AGENT_ID)).toBe(false)
  expect(store.general()).toMatchObject({ id: GENERAL_AGENT_ID, name: '通用', instructions: '', skills: [], revision: 2 })
  const hash = store.definitionHash(GENERAL_AGENT_ID)
  await store.patch(GENERAL_AGENT_ID, { requestId: randomUUID(), baseRevision: 2, instructions: '先说结论' }, actor)
  expect(store.general()).toMatchObject({ instructions: '先说结论', skills: [], revision: 3 })
  expect(store.definitionHash(GENERAL_AGENT_ID)).not.toBe(hash)
  const memory = (await store.createMemory(GENERAL_AGENT_ID, { requestId: randomUUID(), content: '用中文' }, actor)).value
  expect(store.memories(GENERAL_AGENT_ID)).toEqual([memory])
  // A new data directory has none of this, and nothing makes one.
  const fresh = await fixture()
  expect(fresh.store.general()).toBeUndefined()
  expect(fresh.store.isDeleted(GENERAL_AGENT_ID)).toBe(true)
  await expect(fresh.store.createMemory(GENERAL_AGENT_ID, { requestId: randomUUID(), content: '用中文' }, actor)).rejects.toMatchObject({
    code: 'agent-not-found',
  })
})

test('DeepSeek consent is per Agent, survives restart and must be renewed after switching off', async () => {
  const { store, open: reopen, audit } = await fixture({}, LEGACY)
  await keepGeneral(store)
  const agent = (await store.create(definition(), actor)).value
  const patch = (baseRevision: number) => ({ requestId: randomUUID(), baseRevision, canConsultAgents: true })
  const legacy = (await store.patch(agent.id, patch(agent.revision), actor)).value
  expect(legacy.canConsultDeepSeek).toBeUndefined()
  await expect(
    store.patch(GENERAL_AGENT_ID, { requestId: randomUUID(), baseRevision: 2, canConsultDeepSeek: true }, actor),
  ).rejects.toMatchObject({ code: 'agent-consultation-consent' })
  const approved = (await store.patch(agent.id, { ...patch(legacy.revision), canConsultDeepSeek: true }, actor)).value
  await store.close()
  const restored = await reopen()
  stores.push(restored)
  expect(restored.get(agent.id).canConsultDeepSeek).toBe(true)
  expect(restored.general()!.canConsultDeepSeek).toBeUndefined()
  const general = (await restored.patch(GENERAL_AGENT_ID, { ...patch(2), canConsultDeepSeek: true }, actor)).value
  expect(general.canConsultDeepSeek).toBe(true)
  audit.append.mockRejectedValueOnce(new Error('audit unavailable'))
  const off = (await restored.patch(agent.id, { requestId: randomUUID(), baseRevision: approved.revision, canConsultAgents: false }, actor))
    .value
  expect(off.canConsultDeepSeek).toBeUndefined()
  expect((await restored.patch(agent.id, patch(off.revision), actor)).value.canConsultDeepSeek).toBeUndefined()
  expect(restored.general()!.canConsultDeepSeek).toBe(true)
})

test('receiving with own permissions is independent, persists locally, and can be revoked when audit is down', async () => {
  const { store, open: reopen, audit } = await fixture({}, LEGACY)
  await keepGeneral(store)
  const agent = (await store.create(definition(), actor)).value
  const grant = { requestId: randomUUID(), baseRevision: agent.revision, useOwnPermissionsForConsultations: true }
  audit.append.mockRejectedValueOnce(new Error('audit down'))
  await expect(store.patch(agent.id, grant, actor)).rejects.toThrow('audit down')
  expect(store.get(agent.id).useOwnPermissionsForConsultations).toBeUndefined()
  const receiver = (await store.patch(agent.id, grant, actor)).value
  expect(receiver.canConsultAgents).toBeUndefined()
  const general = (
    await store.patch(
      GENERAL_AGENT_ID,
      { requestId: randomUUID(), baseRevision: 2, canConsultAgents: true, canConsultLocalAgents: true },
      actor,
    )
  ).value
  expect(general.useOwnPermissionsForConsultations).toBeUndefined()
  expect(store.exportFile(agent.id, []).file.agent).not.toHaveProperty('useOwnPermissionsForConsultations')
  await store.close()
  const restored = await reopen()
  stores.push(restored)
  expect(restored.get(agent.id).useOwnPermissionsForConsultations).toBe(true)
  expect(restored.general()!.canConsultLocalAgents).toBe(true)
  const olderClient = (
    await restored.patch(
      GENERAL_AGENT_ID,
      { requestId: randomUUID(), baseRevision: general.revision, canConsultAgents: true, canConsultDeepSeek: true },
      actor,
    )
  ).value
  expect(olderClient.canConsultLocalAgents).toBeUndefined()
  expect(olderClient.canConsultDeepSeek).toBe(true)
  audit.append.mockRejectedValueOnce(new Error('audit down'))
  const revoked = await restored.patch(
    agent.id,
    { requestId: randomUUID(), baseRevision: receiver.revision, useOwnPermissionsForConsultations: false },
    actor,
  )
  expect(revoked.audited).toBe(false)
  expect(revoked.value.useOwnPermissionsForConsultations).toBeUndefined()
})

test('a deletion proceeds when the audit fails; a change does not', async () => {
  const { store, audit } = await fixture()
  const { id } = (await store.create(definition(), actor)).value
  audit.append.mockRejectedValue(new Error('audit down'))
  await expect(store.create(definition(), actor)).rejects.toThrow('audit down')
  await expect(store.patch(id, { requestId: randomUUID(), baseRevision: 1, name: 'x' }, actor)).rejects.toThrow('audit down')
  await expect(store.remove(id, randomUUID(), actor)).resolves.toMatchObject({ audited: false })
  expect(store.list()).toEqual([])
})

test('the first-turn block says who wrote what and adds nothing when there is nothing to add', () => {
  const memories = [{ id: 'mem', content: '项目用 pnpm', revision: 1, createdAt: '', updatedAt: '' }]
  expect(firstTurnBrief({ agentName: '通用', engineName: 'Codex', instructions: '  ', memories: [], skillNames: [] })).toBeUndefined()
  const brief = firstTurnBrief({
    agentName: '代码审阅',
    engineName: 'Codex',
    instructions: '只审阅',
    memories,
    skillNames: ['审阅清单', '发版检查'],
  })!
  expect(brief.segments.filter(segment => segment.source === 'user').map(segment => segment.text)).toEqual(['只审阅', '项目用 pnpm'])
  expect(brief.segments[0]).toEqual({ source: 'latch', text: expect.stringContaining('Codex 自带的提示词和工具不变') })
  expect(brief.segments.at(-1)?.text).toContain('「审阅清单」「发版检查」')
  expect(privateInstructions({ instructions: '只审阅', memories })).toBe('只审阅\n\n用户明确维护的记忆：\n\n项目用 pnpm')
})

const V1_GLYPHS = [
  'glasses',
  'library',
  'newspaper',
  'package',
  'pen-line',
  'flask-conical',
  'compass',
  'hammer',
  'lightbulb',
  'list-checks',
  'palette',
  'telescope',
]
async function writeV1(dataDir: string, agents: Array<Record<string, unknown>>, rest: Record<string, unknown> = {}) {
  await mkdir(join(dataDir, 'agents'), { recursive: true, mode: 0o700 })
  const state = {
    version: 1,
    general: { id: GENERAL_AGENT_ID, instructions: '', revision: 1 },
    agents,
    memories: {},
    starts: {},
    receipts: {},
    ...rest,
  }
  await writeFile(join(dataDir, 'agents/custom.json'), JSON.stringify(state), { mode: 0o600 })
}
const v1Agent = (glyph: string, index: number) => ({
  id: `agt_${randomUUID()}`,
  name: `Agent ${index}`,
  description: '',
  harnessId: 'standard',
  mode: 'agent',
  instructions: '',
  skills: [],
  glyph,
  revision: 1,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
})

test('version 1 upgrades to the current format: each of the 12 glyphs gets its fixed avatar, written back and read again', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'latch-custom-agents-'))
  roots.push(dataDir)
  const rows = V1_GLYPHS.map(v1Agent)
  const at = '2026-11-01T00:00:00.000Z'
  const memories = {
    [rows[0]!.id]: [{ id: `mem_${randomUUID()}`, content: '项目用 pnpm', revision: 2, createdAt: at, updatedAt: at }],
    [GENERAL_AGENT_ID]: [{ id: `mem_${randomUUID()}`, content: '用中文', revision: 1, createdAt: at, updatedAt: at }],
  }
  const key = 'a'.repeat(64)
  const starts = { [key]: { harnessId: 'standard', mode: 'agent', customAgentId: rows[1]!.id } }
  const receipts = { ['b'.repeat(64)]: { hash: 'c'.repeat(64), target: rows[2]!.id, audited: true } }
  const general = { id: GENERAL_AGENT_ID, instructions: '先说结论', revision: 3, updatedAt: at }
  await writeV1(dataDir, rows, { memories, starts, receipts, general })
  const audit = { append: vi.fn(async (_record: AuditEvent) => undefined as never) }
  const store = await CustomAgents.open({ dataDir, audit })
  stores.push(store)
  // Everything but the glyphs comes through unchanged, and 通用 waits for the Host to settle it.
  expect(store.memories(rows[0]!.id)).toEqual(memories[rows[0]!.id])
  expect(store.general()).toBeUndefined()
  expect(store.needsGeneralMigration()).toBe(true)
  // Reading the file writes no audit record; only settling 通用 does.
  expect(audit.append).not.toHaveBeenCalled()
  await keepGeneral(store)
  expect(store.memories(GENERAL_AGENT_ID)).toEqual(memories[GENERAL_AGENT_ID])
  expect(store.general()).toMatchObject({ id: GENERAL_AGENT_ID, instructions: '先说结论', name: '通用' })
  expect(store.list().map(({ avatar: _, ...agent }) => agent)).toEqual(rows.map(({ glyph: _, ...agent }) => agent))
  expect((await stat(join(dataDir, 'agents/custom.json'))).mode & 0o777).toBe(0o600)
  const avatars = store.list().map(agent => agent.avatar)
  expect(avatars).toEqual(
    V1_GLYPHS.map((_, index) => ({
      kind: 'face',
      bracket: ['round', 'curly', 'square', 'angle'][index % 4],
      eyes: ['dot', 'arc', 'oval', 'sleepy'][Math.floor(index / 4) % 4],
      hue: ['ink', 'slate', 'pine', 'plum', 'wisteria', 'cocoa', 'sand', 'moss', 'mist'][index % 9],
    })),
  )
  expect(avatars[0]).toEqual({ kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' })
  expect(avatars[11]).toEqual({ kind: 'face', bracket: 'angle', eyes: 'oval', hue: 'pine' })
  // Twelve different faces, as there were twelve different glyphs.
  expect(new Set(avatars.map(item => JSON.stringify(item))).size).toBe(12)
  const disk = JSON.parse(await readFile(join(dataDir, 'agents/custom.json'), 'utf8')) as {
    version: number
    agents: object[]
    memories: unknown
    starts: unknown
    receipts: unknown
    general: { id: string; instructions: string }
  }
  expect(disk.version).toBe(4)
  expect([disk.memories, disk.starts, disk.receipts]).toEqual([memories, starts, receipts])
  expect(disk.general).toMatchObject({ id: GENERAL_AGENT_ID, instructions: general.instructions })
  expect(disk.agents.every(agent => !('glyph' in agent) && 'avatar' in agent)).toBe(true)
  expect(audit.append.mock.calls.map(([record]) => record.action)).toEqual(['agent.changed'])
  await store.close()
  const again = await CustomAgents.open({ dataDir, audit })
  stores.push(again)
  expect(again.list().map(agent => agent.avatar)).toEqual(avatars)
  expect(again.list().map(agent => agent.id)).toEqual(rows.map(row => row.id))
})

test('a legacy Standard option cannot silently grant foreground approvals after upgrading', async () => {
  const { store, dataDir, open: reopen } = await fixture()
  const { id } = (await store.create({ ...definition(), engineOptions: { mode: 'never' } }, actor)).value
  const external = (await store.create({ ...definition(), harnessId: 'codex', engineOptions: { mode: 'auto' } }, actor)).value
  const readOnly = (await store.create({ ...definition(), engineOptions: { '~mode': 'plan' } }, actor)).value
  const ask = (await store.create({ ...definition(), engineOptions: { mode: 'ask' } }, actor)).value
  await store.close()
  const path = join(dataDir, 'agents/custom.json')
  const disk = JSON.parse(await readFile(path, 'utf8'))
  disk.version = 2
  // Version 2 always had a 通用; this one picked a built-in mode too.
  disk.general = { id: GENERAL_AGENT_ID, instructions: '先说结论', revision: 1, engineOptions: { '~mode': 'never' } }
  await writeFile(path, JSON.stringify(disk), { mode: 0o600 })
  const again = await reopen()
  stores.push(again)
  await keepGeneral(again)
  expect(again.get(id).engineOptions).toBeUndefined()
  expect(again.general()!.engineOptions).toBeUndefined()
  expect(again.get(external.id).engineOptions).toEqual({ mode: 'auto' })
  expect(again.get(readOnly.id).engineOptions).toEqual({ mode: 'plan' })
  expect(again.get(ask.id).engineOptions).toEqual({ mode: 'ask' })
})

test('migration only preserves old schedule hashes that still describe how the schedule runs', async () => {
  const { store, dataDir, open: reopen } = await fixture()
  const cases: (Partial<Pick<CustomAgentCreate, 'engineOptions' | 'mode'>> & { retain: boolean })[] = [
    { retain: true },
    { engineOptions: {}, retain: true },
    { engineOptions: { '~mode': 'ask' }, retain: true },
    { engineOptions: { '~mode': 'plan' }, retain: true },
    { engineOptions: { mode: 'plan' }, mode: 'chat', retain: false },
    ...['rule', 'model', 'never'].map(mode => ({ engineOptions: { mode }, retain: false })),
  ]
  const rows = await Promise.all(
    cases.map(async ({ retain, ...config }) => ({ agent: (await store.create({ ...definition(), ...config }, actor)).value, retain })),
  )
  await store.close()
  const path = join(dataDir, 'agents/custom.json')
  const disk = JSON.parse(await readFile(path, 'utf8'))
  disk.version = 2
  disk.general = { id: GENERAL_AGENT_ID, instructions: '先说结论', revision: 1, engineOptions: { mode: 'ask' } }
  await writeFile(path, JSON.stringify(disk), { mode: 0o600 })
  const again = await reopen()
  stores.push(again)
  await keepGeneral(again)
  // The 通用 kept as an ordinary Agent hashes as one, and its old schedule mode goes along (general-migration.test.ts
  // covers what that does to its schedules).
  const keptGeneralHash = (engineOptions: Record<string, string>) =>
    sha256Hex(
      canonicalJson({
        id: GENERAL_AGENT_ID,
        instructions: '先说结论',
        skills: [],
        tools: null,
        harness: 'standard',
        mode: 'agent',
        model: null,
        engineOptions,
        memories: [],
      }),
    )
  expect(again.definitionHash(GENERAL_AGENT_ID)).toBe(keptGeneralHash({ mode: 'ask' }))
  await again.patch(GENERAL_AGENT_ID, { requestId: randomUUID(), baseRevision: 2, engineOptions: { mode: 'rule' } }, actor)
  expect(again.definitionHash(GENERAL_AGENT_ID)).toBe(keptGeneralHash({ mode: 'ask' }))
  for (const { agent, retain } of rows) {
    const oldHash = sha256Hex(
      canonicalJson({
        id: agent.id,
        instructions: agent.instructions,
        skills: agent.skills,
        tools: null,
        harness: agent.harnessId,
        mode: agent.mode,
        model: null,
        ...(agent.engineOptions ? { engineOptions: agent.engineOptions } : {}),
        memories: [],
      }),
    )
    expect(again.definitionHash(agent.id) === oldHash).toBe(retain)
    if (agent.engineOptions?.['~mode'] === 'plan') {
      await again.patch(agent.id, { requestId: randomUUID(), baseRevision: 1, engineOptions: { mode: 'plan' } }, actor)
      expect(again.definitionHash(agent.id)).toBe(oldHash)
      await again.patch(agent.id, { requestId: randomUUID(), baseRevision: 2, engineOptions: { mode: 'ask' } }, actor)
      expect(again.definitionHash(agent.id)).not.toBe(oldHash)
    }
  }
})

test('a failed write-back of the upgrade leaves the version 1 file, read and upgraded again next time', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'latch-custom-agents-'))
  roots.push(dataDir)
  const rows = V1_GLYPHS.slice(0, 3).map(v1Agent)
  await writeV1(dataDir, rows)
  const original = await readFile(join(dataDir, 'agents/custom.json'), 'utf8')
  const audit = { append: vi.fn(async (_record: AuditEvent) => undefined as never) }
  const failing = await CustomAgents.open({
    dataDir,
    audit,
    atomicFs: {
      open,
      async rename() {
        throw new Error('disk full')
      },
    },
  })
  expect(failing.list().map(agent => agent.avatar.bracket)).toEqual(['round', 'curly', 'square'])
  await failing.close()
  expect(await readFile(join(dataDir, 'agents/custom.json'), 'utf8')).toBe(original)
  const again = await CustomAgents.open({ dataDir, audit })
  stores.push(again)
  expect(again.list().map(agent => agent.avatar.bracket)).toEqual(['round', 'curly', 'square'])
  expect(JSON.parse(await readFile(join(dataDir, 'agents/custom.json'), 'utf8'))).toMatchObject({ version: 4 })
})

test('a version 1 file with an unknown glyph, or a version 2 file with an unknown avatar, is refused and kept', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'latch-custom-agents-'))
  roots.push(dataDir)
  const audit = { append: vi.fn(async (_record: AuditEvent) => undefined as never) }
  await writeV1(dataDir, [v1Agent('sparkles', 0)])
  await expect(CustomAgents.open({ dataDir, audit })).rejects.toMatchObject({ code: 'agent-journal-invalid' })
  expect(JSON.parse(await readFile(join(dataDir, 'agents/custom.json'), 'utf8'))).toMatchObject({ version: 1 })
  for (const avatar of [
    { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'red' },
    { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink', mouth: 'smile' },
    { kind: 'image', url: 'https://example.test/a.png' },
  ]) {
    const { glyph: _, ...agent } = v1Agent('glasses', 0)
    await writeFile(
      join(dataDir, 'agents/custom.json'),
      JSON.stringify({
        version: 2,
        general: { id: GENERAL_AGENT_ID, instructions: '', revision: 1 },
        agents: [{ ...agent, avatar }],
        memories: {},
        starts: {},
        receipts: {},
      }),
      { mode: 0o600 },
    )
    await expect(CustomAgents.open({ dataDir, audit })).rejects.toMatchObject({ code: 'agent-journal-invalid' })
  }
})

test('a new agent gets a dot-matrix icon and hue no other agent has', async () => {
  const { store } = await fixture()
  const made = []
  for (let index = 0; index < 5; index++) made.push((await store.create(definition(), actor)).value.avatar)
  expect(made.map(avatar => (avatar.kind === 'matrix' ? avatar.icon : null))).toEqual(['cat', 'shiba', 'fox', 'owl', 'orca'])
  expect(made.map(avatar => avatar.hue)).toEqual(['ink', 'slate', 'pine', 'plum', 'wisteria'])
  // A pair freed by a change is offered again before any later one.
  const first = store.list()[0]!
  await store.patch(first.id, { requestId: randomUUID(), baseRevision: 1, avatar: { ...first.avatar, hue: 'moss' } }, actor)
  expect((await store.create(definition(), actor)).value.avatar).toEqual({
    kind: 'matrix',
    bracket: 'round',
    eyes: 'dot',
    hue: 'ink',
    icon: 'cat',
    tone: 'spark',
  })
  // All pairs taken: it still answers, cycling.
  const all = DEFAULT_MATRIX_ICONS.flatMap(icon =>
    AGENT_HUES.map(hue => ({
      avatar: { kind: 'matrix' as const, bracket: 'round' as const, eyes: 'dot' as const, hue, icon, tone: 'spark' as const },
    })),
  )
  expect(new Set(all.map(item => `${item.avatar.icon}:${item.avatar.hue}`)).size).toBe(DEFAULT_MATRIX_ICONS.length * AGENT_HUES.length)
  expect(avatarFor(all)).toEqual({ kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'ink', icon: 'cat', tone: 'spark' })
})

test('the avatar changes through the audited patch: strict, answered by its receipt on a retry, audited by hashes only', async () => {
  const { store, audit } = await fixture()
  const created = (await store.create(definition(), actor)).value
  const hash = store.definitionHash(created.id)
  const request = {
    requestId: randomUUID(),
    baseRevision: 1,
    avatar: { kind: 'face' as const, bracket: 'curly' as const, eyes: 'arc' as const, hue: 'plum' as const },
  }
  const patched = (await store.patch(created.id, request, actor)).value
  expect(patched).toMatchObject({ revision: 2, avatar: request.avatar })
  // A name or avatar is not something a run receives.
  expect(store.definitionHash(created.id)).toBe(hash)
  const calls = audit.append.mock.calls.length
  expect((await store.patch(created.id, request, actor)).value.revision).toBe(2)
  expect(audit.append.mock.calls.length).toBe(calls)
  await expect(store.patch(created.id, { ...request, avatar: { ...request.avatar, hue: 'sand' } }, actor)).rejects.toMatchObject({
    code: 'request-conflict',
  })
  const last = audit.append.mock.calls.at(-1) as unknown as [{ action: string; detail: Record<string, unknown> }]
  expect(last[0]).toMatchObject({ action: 'agent.changed', target: created.id })
  expect(Object.keys(last[0].detail).sort()).toEqual(['after', 'before', 'customAgentId', 'kind', 'operation'])
  for (const avatar of [
    { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'red' },
    { kind: 'face', bracket: 'round', eyes: 'dot' },
    { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink', blush: true },
    { kind: 'image', bracket: 'round', eyes: 'dot', hue: 'ink' },
    { kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'ink', icon: 'not-a-matrix-icon' },
    { kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'ink', icon: 'cat', tone: 'neon' },
  ])
    expect(() => store.patch(created.id, { requestId: randomUUID(), baseRevision: 2, avatar } as never, actor)).toThrow()
  expect(() => store.patch(created.id, { requestId: randomUUID(), baseRevision: 2, glyph: 'glasses' } as never, actor)).toThrow()
  expect(store.get(created.id).avatar).toEqual(request.avatar)

  const matrixAvatar = {
    kind: 'matrix' as const,
    bracket: 'round' as const,
    eyes: 'dot' as const,
    hue: 'coral' as const,
    icon: 'orca' as const,
    tone: 'spark' as const,
  }
  const asMatrix = (await store.patch(created.id, { requestId: randomUUID(), baseRevision: 2, avatar: matrixAvatar }, actor)).value
  expect(asMatrix).toMatchObject({ revision: 3, avatar: matrixAvatar })
  const withPic = (await store.setAvatarImage(created.id, { requestId: randomUUID(), baseRevision: 3, image: 'a'.repeat(64) }, actor)).value
  expect(withPic.avatar).toMatchObject({ kind: 'image', icon: 'orca', tone: 'spark', hue: 'coral' })
  const restored = (await store.clearAvatarImage(created.id, { requestId: randomUUID(), baseRevision: 4 }, actor)).value
  expect(restored.avatar).toEqual(matrixAvatar)
})

test('GitHub: turning it on or adding a repository is audited first; turning it off or removing one is not held up', async () => {
  const changed = vi.fn()
  const { store, audit, open: reopen } = await fixture({ consultationChanged: changed })
  const agent = (await store.create(definition(), actor)).value
  const before = store.definitionHash(agent.id)
  const on = { requestId: randomUUID(), baseRevision: agent.revision, canUseGitHub: true, githubRepos: ['octo-org/example'] }
  audit.append.mockRejectedValueOnce(new Error('audit down'))
  await expect(store.patch(agent.id, on, actor)).rejects.toThrow('audit down')
  expect(store.get(agent.id)).not.toHaveProperty('canUseGitHub')
  const granted = await store.patch(agent.id, on, actor)
  expect(granted.audited).toBe(true)
  expect(granted.value).toMatchObject({ canUseGitHub: true, githubRepos: ['octo-org/example'] })
  expect(store.definitionHash(agent.id)).not.toBe(before)

  // Stored in one form: the host lower case, github.com left out, a repeat dropped, whatever the case.
  const normalized = await store.patch(
    agent.id,
    {
      requestId: randomUUID(),
      baseRevision: granted.value.revision,
      githubRepos: ['octo-org/example', 'GitHub.Example.Test/octo-org/example', 'github.com/Octo-Org/Example'],
    },
    actor,
  )
  expect(normalized.value.githubRepos).toEqual(['octo-org/example', 'github.example.test/octo-org/example'])
  for (const githubRepos of [
    ['https://github.com/octo-org/example'],
    ['octo-org'],
    ['octo-org/example/extra/more'],
    Array.from({ length: 17 }, (_, at) => `octo-org/example-${at}`),
  ])
    await expect(async () =>
      store.patch(agent.id, { requestId: randomUUID(), baseRevision: normalized.value.revision, githubRepos }, actor),
    ).rejects.toMatchObject({ name: 'ZodError' })
  expect(changed).not.toHaveBeenCalled()

  // Adding one is a grant: the audit must be written.
  const add = {
    requestId: randomUUID(),
    baseRevision: normalized.value.revision,
    githubRepos: ['octo-org/example', 'github.example.test/octo-org/example', 'octo-org/other'],
  }
  audit.append.mockRejectedValueOnce(new Error('audit down'))
  await expect(store.patch(agent.id, add, actor)).rejects.toThrow('audit down')
  expect(store.get(agent.id).githubRepos).toHaveLength(2)

  // Removing one revokes at once, written or not.
  audit.append.mockRejectedValueOnce(new Error('audit down'))
  const removed = await store.patch(
    agent.id,
    { requestId: randomUUID(), baseRevision: normalized.value.revision, githubRepos: ['octo-org/example'] },
    actor,
  )
  expect(removed.audited).toBe(false)
  expect(removed.value.githubRepos).toEqual(['octo-org/example'])
  expect(changed).toHaveBeenLastCalledWith(agent.id, expect.objectContaining({ githubOff: true }))

  // So does the switch; the repositories stay for when it is turned on again.
  changed.mockClear()
  audit.append.mockRejectedValueOnce(new Error('audit down'))
  const off = await store.patch(agent.id, { requestId: randomUUID(), baseRevision: removed.value.revision, canUseGitHub: false }, actor)
  expect(off.audited).toBe(false)
  expect(off.value.canUseGitHub).toBeUndefined()
  expect(off.value.githubRepos).toEqual(['octo-org/example'])
  expect(changed).toHaveBeenLastCalledWith(agent.id, expect.objectContaining({ githubOff: true }))

  // Not carried in an exported file: an imported Agent starts with it off.
  const on2 = await store.patch(agent.id, { requestId: randomUUID(), baseRevision: off.value.revision, canUseGitHub: true }, actor)
  const exported = JSON.stringify(store.exportFile(agent.id, []).file)
  expect(exported).not.toContain('canUseGitHub')
  expect(exported).not.toContain('octo-org')
  await store.close()
  const restored = await reopen()
  stores.push(restored)
  expect(restored.get(agent.id)).toMatchObject({ canUseGitHub: true, githubRepos: ['octo-org/example'], revision: on2.value.revision })
})

test('GitHub events wake an Agent only with GitHub on and a repository listed, and go when either goes', async () => {
  const wakesChanged = vi.fn()
  const { store, open: reopen } = await fixture({ wakesChanged })
  const agent = (await store.create(definition(), actor)).value
  const request = (baseRevision: number, body: Record<string, unknown>) => ({ requestId: randomUUID(), baseRevision, ...body })
  // Off by default, and refused while the Agent has no GitHub access or no repository.
  expect(agent).not.toHaveProperty('wakeOn')
  await expect(async () => store.patch(agent.id, request(agent.revision, { wakeOn: { ciFailed: true } }), actor)).rejects.toMatchObject({
    code: 'agent-wake-needs-github',
  })
  await expect(async () =>
    store.patch(agent.id, request(agent.revision, { canUseGitHub: true, wakeOn: { reviewRequested: true } }), actor),
  ).rejects.toMatchObject({ code: 'agent-wake-needs-github' })
  await expect(async () =>
    store.create({ ...definition(), requestId: randomUUID(), name: '事件', wakeOn: { ciFailed: true } }, actor),
  ).rejects.toMatchObject({ code: 'agent-wake-needs-github' })
  expect(wakesChanged).not.toHaveBeenCalled()

  const on = await store.patch(
    agent.id,
    request(agent.revision, {
      canUseGitHub: true,
      githubRepos: ['octo-org/example'],
      wakeOn: { reviewRequested: true, issueLabel: '  agent ' },
    }),
    actor,
  )
  expect(on.value.wakeOn).toEqual({ reviewRequested: true, issueLabel: 'agent' })
  expect(wakesChanged).toHaveBeenCalledTimes(1)

  // A label is one line of at most 50 characters, and never a list.
  for (const issueLabel of ['', '   ', 'a'.repeat(51), 'bug,agent', 'two\nlines'])
    await expect(async () => store.patch(agent.id, request(on.value.revision, { wakeOn: { issueLabel } }), actor)).rejects.toMatchObject({
      code: 'agent-wake-label',
    })
  await expect(async () =>
    store.patch(agent.id, request(on.value.revision, { wakeOn: { reviewRequested: false } }), actor),
  ).rejects.toMatchObject({ name: 'ZodError' })

  // A change that is about something else leaves the poller alone.
  const renamed = await store.patch(agent.id, request(on.value.revision, { description: '看 PR' }), actor)
  expect(renamed.value.wakeOn).toEqual(on.value.wakeOn)
  expect(wakesChanged).toHaveBeenCalledTimes(1)

  // Kept across a restart.
  await store.close()
  const restored = await reopen()
  stores.push(restored)
  expect(restored.get(agent.id).wakeOn).toEqual({ reviewRequested: true, issueLabel: 'agent' })

  // An empty setting and null both switch every event off.
  const none = await restored.patch(agent.id, request(renamed.value.revision, { wakeOn: {} }), actor)
  expect(none.value).not.toHaveProperty('wakeOn')
  const again = await restored.patch(agent.id, request(none.value.revision, { wakeOn: { ciFailed: true } }), actor)
  expect(again.value.wakeOn).toEqual({ ciFailed: true })

  // Removing the last repository, or switching GitHub off, takes the events with it: they do not come back by themselves.
  const bare = await restored.patch(agent.id, request(again.value.revision, { githubRepos: [] }), actor)
  expect(bare.value).not.toHaveProperty('wakeOn')
  const back = await restored.patch(agent.id, request(bare.value.revision, { githubRepos: ['octo-org/example'] }), actor)
  expect(back.value).not.toHaveProperty('wakeOn')
  const armed = await restored.patch(agent.id, request(back.value.revision, { wakeOn: { ciFailed: true } }), actor)
  const off = await restored.patch(agent.id, request(armed.value.revision, { canUseGitHub: false }), actor)
  expect(off.value).not.toHaveProperty('wakeOn')
  expect(off.value.githubRepos).toEqual(['octo-org/example'])
  // Not carried in an exported file.
  expect(JSON.stringify(restored.exportFile(agent.id, []).file)).not.toContain('wakeOn')
})

test('the GitHub guidance joins an Agent’s private instructions and first brief only when it is on', () => {
  const base = { instructions: '', memories: [] }
  expect(privateInstructions(base)).not.toContain('github_read')
  expect(privateInstructions({ ...base, github: true })).toContain('github_read')
  const delivery = { agentName: '代码审阅', engineName: 'Standard', instructions: '', memories: [], skillNames: [] }
  expect(firstTurnBrief(delivery)).toBeUndefined()
  expect(JSON.stringify(firstTurnBrief({ ...delivery, github: true }))).toContain('github_read')
  // With code dispatch on too, and only then, it says what draft_delivery does and that the person delivers.
  expect(privateInstructions({ ...base, github: true })).not.toContain('draft_delivery')
  const both = privateInstructions({ ...base, github: true, deliveryDraft: true })
  expect(both).toContain('draft_delivery')
  expect(both).toContain('the person does that with one press')
  expect(both).toContain('这些由用户按一下完成')
  expect(JSON.stringify(firstTurnBrief({ ...delivery, github: true, deliveryDraft: true }))).toContain('draft_delivery')
})

test('supports explicit capability grants at creation time with consultation consent, work-computer isolation, and audit-before-write', async () => {
  const { store, audit } = await fixture()
  const created = await store.create(
    {
      ...definition(),
      canDispatchCode: true,
      canSearchWeb: true,
      canUseGitHub: true,
      canConsultAgents: true,
      canConsultDeepSeek: true,
      canConsultLocalAgents: true,
      useOwnPermissionsForConsultations: false,
      githubRepos: ['Latch-Code/Latch', 'latch-code/latch'],
    },
    actor,
  )
  expect(created.value).toMatchObject({
    canDispatchCode: true,
    canSearchWeb: true,
    canUseGitHub: true,
    canConsultAgents: true,
    canConsultLocalAgents: true,
    githubRepos: ['Latch-Code/Latch'],
  })
  // False flags and superseded consultation scopes stay absent so creation matches patch's normalized storage.
  expect(created.value.canConsultDeepSeek).toBeUndefined()
  expect(created.value.useOwnPermissionsForConsultations).toBeUndefined()
  expect(audit.append).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: 'agent.changed',
      detail: expect.objectContaining({ kind: 'agent', operation: 'create', customAgentId: created.value.id }),
    }),
  )

  await expect(store.create({ ...definition(), canConsultLocalAgents: true }, actor)).rejects.toMatchObject({
    status: 400,
    code: 'agent-consultation-consent',
  })

  await expect(
    store.create(
      {
        ...definition(),
        workComputer: { hostId: 'a'.repeat(52), agentId: `agt_${randomUUID()}` },
        canDispatchCode: true,
      },
      actor,
    ),
  ).rejects.toMatchObject({ status: 400, code: 'agent-work-computer-local' })

  audit.append.mockRejectedValueOnce(new Error('audit disk full'))
  const beforeCount = store.list().length
  await expect(store.create({ ...definition(), canDispatchCode: true }, actor)).rejects.toThrow('audit disk full')
  expect(store.list()).toHaveLength(beforeCount)
})

test('dispatch defaults survive restarts and unrelated edits without granting dispatch or affecting schedules or exports', async () => {
  const { store, open: reopen, audit } = await fixture()
  const profile = {
    harnessId: 'standard',
    modelId: JSON.stringify(['service', 'private-model']),
    effort: 'high',
    permission: 'ask',
  } as const
  const dispatchPreferences = { mode: 'always', profile, worktree: false, returnScope: 'none' } as const
  const created = (await store.create({ ...definition(), dispatchPreferences }, actor)).value
  expect(created.canDispatchCode).toBeUndefined()
  expect(created.dispatchPreferences).toEqual(dispatchPreferences)
  const before = store.definitionHash(created.id)
  const changed = { ...dispatchPreferences, mode: 'defaults' as const }
  const input = { requestId: randomUUID(), baseRevision: created.revision, dispatchPreferences: changed }
  const saved = await store.patch(created.id, input, actor)
  expect(await store.patch(created.id, input, actor)).toEqual(saved)
  expect(store.definitionHash(created.id)).toBe(before)
  expect(store.exportFile(created.id, []).file.agent).not.toHaveProperty('dispatchPreferences')
  expect(JSON.stringify(audit.append.mock.calls)).not.toContain('private-model')
  await store.close()
  const again = await reopen()
  stores.push(again)
  const renamed = await again.patch(created.id, { requestId: randomUUID(), baseRevision: saved.value.revision, name: '审阅' }, actor)
  expect(renamed.value.dispatchPreferences).toEqual(changed)
  const clear = { requestId: randomUUID(), baseRevision: renamed.value.revision, dispatchPreferences: null }
  expect((await again.patch(created.id, clear, actor)).value.dispatchPreferences).toBeUndefined()
})

test('withholding the shared profile, letting the Mac sleep and closing the reach list proceed without their audit; the reverse does not', async () => {
  const { store, audit } = await fixture()
  let agent = (await store.create(definition(), actor)).value
  type Change = Omit<CustomAgentPatch, 'requestId' | 'baseRevision'>
  const patch = async (change: Change, down: boolean) => {
    if (down) audit.append.mockRejectedValueOnce(new Error('audit down'))
    const result = await store.patch(agent.id, { requestId: randomUUID(), baseRevision: agent.revision, ...change }, actor).then(
      ({ audited }) => audited,
      (error: Error) => error.message,
    )
    audit.append.mockReset()
    // A refused edit leaves the record as it was.
    if (typeof result === 'string') expect(store.get(agent.id)).toEqual(agent)
    agent = store.get(agent.id)
    return result
  }
  expect(await patch({ keepAwakeForSchedules: true }, false)).toBe(true)
  const narrower: Change[] = [{ generalFacts: false }, { keepAwakeForSchedules: false }, { reach: { mode: 'listed', people: [] } }]
  for (const change of narrower) expect(await patch(change, true), JSON.stringify(change)).toBe(false)
  expect(agent).toMatchObject({ generalFactsOff: true, reach: { mode: 'listed', people: [] } })
  expect(agent.keepAwakeForSchedules).toBeUndefined()
  const wider: Change[] = [{ generalFacts: true }, { keepAwakeForSchedules: true }, { reach: null }]
  for (const change of wider) expect(await patch(change, true), JSON.stringify(change)).toBe('audit down')
})

test('a patch that only tightens dispatch proceeds without its audit, judged by what is stored; anything wider does not', async () => {
  const { store, audit } = await fixture()
  const profile = { harnessId: 'standard', modelId: 'm', permission: 'ask' } as const
  const free = { mode: 'defaults', profile, worktree: true, returnScope: 'summary' } as const
  const grants = { canDispatchCode: true, canSearchWeb: true, canUseGitHub: true, githubRepos: ['octo-org/example'] }
  /** Saves `stored` with a working audit, then patches it with a failing one. */
  const attempt = async (stored: CustomAgentPatch['dispatchPreferences'], change: Omit<CustomAgentPatch, 'requestId' | 'baseRevision'>) => {
    const agent = (
      await store.create(
        { ...definition(), ...grants, wakeOn: { ciFailed: true }, ...(stored ? { dispatchPreferences: stored } : {}) },
        actor,
      )
    ).value
    audit.append.mockRejectedValueOnce(new Error('audit down'))
    const result = await store.patch(agent.id, { requestId: randomUUID(), baseRevision: agent.revision, ...change }, actor).then(
      ({ audited, value }) => ({ audited, value }),
      (error: Error) => error.message,
    )
    audit.append.mockReset()
    const after = store.get(agent.id)
    if (typeof result === 'string') expect(after).toEqual(agent)
    else expect(after).toEqual(result.value)
    return result
  }
  const tightened: Array<[CustomAgentPatch['dispatchPreferences'], Omit<CustomAgentPatch, 'requestId' | 'baseRevision'>]> = [
    [free, { dispatchPreferences: { ...free, mode: 'smart' } }],
    [free, { dispatchPreferences: { ...free, mode: 'always' } }],
    [{ ...free, mode: 'smart' }, { dispatchPreferences: { ...free, mode: 'always' } }],
    [free, { dispatchPreferences: { ...free, returnScope: 'none' } }],
    // Nothing stored reads as `smart` with Code's defaults and everything returned.
    [undefined, { dispatchPreferences: { mode: 'always' } }],
    [{ mode: 'defaults' }, { dispatchPreferences: null }],
    [{ mode: 'defaults' }, { dispatchPreferences: { mode: 'defaults', returnScope: 'summary-and-evidence' } }],
    // Merged edits: other grants taken away, or sent again as they are stored.
    [free, { dispatchPreferences: { ...free, mode: 'always' }, canSearchWeb: false, githubRepos: [], wakeOn: null }],
    [free, { dispatchPreferences: { ...free, mode: 'always' }, canSearchWeb: true, name: '代码审阅' }],
    [free, { dispatchPreferences: free, canSearchWeb: false }],
    [free, { wakeOn: null }],
  ]
  for (const [stored, change] of tightened) expect(await attempt(stored, change), JSON.stringify(change)).toMatchObject({ audited: false })

  const always = { ...free, mode: 'always' } as const
  const wider: typeof tightened = [
    [always, { dispatchPreferences: { ...always, mode: 'smart' } }],
    [{ ...free, mode: 'smart' }, { dispatchPreferences: free }],
    [undefined, { dispatchPreferences: { mode: 'defaults' } }],
    [{ mode: 'always' }, { dispatchPreferences: null }],
    // A named scope makes a dispatch with another one ask; dropping it does not.
    [{ mode: 'defaults', returnScope: 'summary-and-evidence' }, { dispatchPreferences: null }],
    // Dropping a profile moves work to Code's own default, which is another configuration.
    [free, { dispatchPreferences: null }],
    [free, { dispatchPreferences: { ...always, profile: { ...profile, permission: 'rule' } } }],
    [free, { dispatchPreferences: { ...always, profile: { ...profile, modelId: 'other' } } }],
    [free, { dispatchPreferences: { ...always, worktree: false } }],
    [free, { dispatchPreferences: { ...always, returnScope: 'summary-and-evidence' } }],
    [free, { dispatchPreferences: { mode: 'always', profile, worktree: true } }],
    // A profile that allows routine edits is reviewed on every start, so leaving it can start work unasked.
    [{ ...free, profile: { ...profile, permission: 'rule' } }, { dispatchPreferences: free }],
    // A stricter level never carries another edit with it.
    [free, { dispatchPreferences: always, name: '另一个名字' }],
    [free, { dispatchPreferences: always, canConsultAgents: true }],
    [free, { dispatchPreferences: always, githubRepos: ['octo-org/other'] }],
    [free, { dispatchPreferences: always, wakeOn: { reviewRequested: true } }],
    [free, { dispatchPreferences: always, pinned: true }],
  ]
  for (const [stored, change] of wider) expect(await attempt(stored, change), JSON.stringify(change)).toBe('audit down')
})

test('dispatch profiles accept opaque model IDs but reject invalid modes, wider permissions and arbitrary start config', () => {
  const profile = { harnessId: 'standard', modelId: JSON.stringify(['p', 'm'.repeat(600)]), effort: 'high' }
  const valid = { mode: 'smart', profile }
  expect(dispatchPreferencesSchema.parse(valid)).toEqual(valid)
  expect(dispatchPreferencesSchema.safeParse({ ...valid, mode: 'unknown' }).success).toBe(false)
  for (const extra of [{ permission: 'never' }, { config: [] }, { modelId: 'm'.repeat(1025) }, { effort: 'e'.repeat(257) }]) {
    expect(dispatchPreferencesSchema.safeParse({ ...valid, profile: { ...profile, ...extra } }).success).toBe(false)
  }
})

test('personal skill edits persist per owner, participate in the run definition, and keep their text out of audit', async () => {
  const { store, open: reopen, audit } = await fixture()
  const skill = { id: randomUUID(), name: '周报方法', description: '整理周报时', content: '先写定案，再写待确认的问题。' }
  const first = (await store.create(definition(), actor)).value
  const second = (await store.create(definition(), actor)).value
  const before = store.definitionHash(first.id)
  const write = { requestId: randomUUID(), baseRevision: first.revision, ownSkills: [skill] }
  await store.patch(first.id, write, actor)
  await store.patch(first.id, write, actor)
  expect(store.definitionHash(first.id)).not.toBe(before)
  expect(store.get(second.id).ownSkills).toBeUndefined()
  await expect(store.patch(first.id, { ...write, requestId: randomUUID() }, actor)).rejects.toMatchObject({ status: 409 })
  expect(JSON.stringify(audit.append.mock.calls)).not.toContain(skill.content)
  await store.close()
  const saved = await reopen()
  stores.push(saved)
  expect(saved.get(first.id).ownSkills).toEqual([skill])
  await saved.patch(first.id, { requestId: randomUUID(), baseRevision: saved.get(first.id).revision, ownSkills: [] }, actor)
  expect(saved.definitionHash(first.id)).toBe(before)
})

const skillProposal = (store: CustomAgents, owner: string, content: string, external = false) =>
  store.propose({
    owner,
    actor: { listener: 'host' },
    key: randomUUID(),
    origin: 'agent',
    skill: { name: 'JSONL 回归', description: '检查离线样本' },
    content,
    external,
    source: { sessionId: 'topic-1', messageId: 'proposal-turn' },
  })

test('the learning overview ranks only the most recent skill per live local owner, including 通用', async () => {
  let now = Date.parse('2026-11-01T00:00:00Z')
  const { store } = await fixture({ now: () => now++ }, LEGACY)
  await keepGeneral(store)
  const skill = (name: string) => ({ id: randomUUID(), name, description: '内部说明', content: '内部步骤' })
  const first = skill('整理进展')
  const second = skill('release-check')
  const early = (await store.create({ ...definition(), ownSkills: [first, second] }, actor)).value
  const create = async (name: string) => (await store.create({ ...definition(), name, ownSkills: [skill(name)] }, actor)).value
  const older = await create('报告')
  const later = await create('核对')
  await store.patch(GENERAL_AGENT_ID, { requestId: randomUUID(), baseRevision: 2, ownSkills: [skill('归纳')] }, actor)
  await store.create(
    {
      ...definition(),
      name: '工作电脑',
      workComputer: { hostId: 'a'.repeat(52), agentId: `agt_${randomUUID()}` },
      ownSkills: [skill('远程')],
    },
    actor,
  )
  const owners = () => store.learningOverview().items.map(item => item.owner)
  expect(owners()).toEqual([GENERAL_AGENT_ID, later.id, older.id])
  await store.skillUse(
    { owner: early.id, name: second.name, sessionId: 'chat', runId: 'run', messageId: 'message', bindings: store.skillBindings(early.id)! },
    'apply',
    actor,
  )
  expect(owners()).toEqual([early.id, GENERAL_AGENT_ID, later.id])
  expect(store.learningOverview().items[0]).toMatchObject({ skillId: second.id, uses: 1, rated: 0, name: second.name })
  setKnownSecrets('test-skill-overview', [second.name])
  try {
    expect(store.learningOverview().items[0]!.name).not.toContain(second.name)
  } finally {
    setKnownSecrets('test-skill-overview', [])
  }
  await store.remove(early.id, randomUUID(), actor)
  expect(owners()).toEqual([GENERAL_AGENT_ID, later.id, older.id])
})

test('only one concurrent skill proposal can create the same name, even when the loser is retried after restart', async () => {
  const { store, open: reopen } = await fixture()
  const { id } = (await store.create(definition(), actor)).value
  const a = await skillProposal(store, id, '先检查样本数')
  const b = await skillProposal(store, id, '先检查总耗时')
  expect([a.skillChange, b.skillChange]).toEqual(['create', 'create'])
  const first = randomUUID()
  const second = randomUUID()
  const results = await Promise.allSettled([store.saveProposal(id, a.id, first, actor), store.saveProposal(id, b.id, second, actor)])
  expect(results).toMatchObject([
    { status: 'fulfilled', value: { value: { proposal: { state: 'saved', skillVersion: 1 } } } },
    { status: 'rejected', reason: { status: 409, code: 'agent-changed' } },
  ])
  await store.close()
  const again = await reopen()
  stores.push(again)
  expect(again.proposals(id).find(row => row.id === b.id)).toMatchObject({ state: 'pending', skillChange: 'conflict' })
  await expect(again.saveProposal(id, b.id, second, actor)).rejects.toMatchObject({ code: 'agent-changed' })
  await again.saveProposal(id, a.id, first, actor)
  expect(again.learning(id).histories).toMatchObject([{ current: { version: 1, skill: { content: a.content } }, previous: [] }])
})

test('manual edits invalidate pending updates, and restoring the same text never revalidates the stale proposal', async () => {
  const { store, audit, open: reopen } = await fixture()
  const { id } = (await store.create(definition(), actor)).value
  const initial = await skillProposal(store, id, '原版步骤，核对错误样本', true)
  await store.saveProposal(id, initial.id, randomUUID(), actor)
  const original = store.get(id).ownSkills![0]!
  const pending = await skillProposal(store, id, '建议改用在线样本')
  expect(pending).toMatchObject({ skillChange: 'update', skillVersion: 1, previousSkill: original })
  const v1 = store.definitionHash(id)
  const edited = { ...original, name: 'jsonl 回归', content: '手动修订，保留离线模式' }
  const { value: updated } = await store.patch(
    id,
    {
      requestId: randomUUID(),
      baseRevision: store.get(id).revision,
      ownSkills: [edited],
    },
    actor,
  )
  expect(store.definitionHash(id)).not.toBe(v1)
  await expect(store.saveProposal(id, pending.id, randomUUID(), actor)).rejects.toMatchObject({ status: 409, code: 'agent-changed' })
  expect(store.get(id).ownSkills).toEqual([edited])
  const restore = { requestId: randomUUID(), skillId: original.id, baseRevision: updated.revision, version: 1 }
  await store.restoreSkillVersion(id, restore, actor)
  expect(store.definitionHash(id)).toBe(v1)
  const restored = store.learning(id)
  expect(store.learningOverview().items).toMatchObject([{ owner: id, version: 3, origin: 'restore', fromVersion: 1, uses: 0 }])
  expect(restored.histories).toMatchObject([
    {
      current: { version: 3, origin: 'restore', fromVersion: 1, skill: original, external: true, source: initial.source },
      previous: [
        { version: 2, origin: 'manual', skill: edited },
        { version: 1, origin: 'proposal', skill: original },
      ],
      uses: [],
    },
  ])
  await store.close()
  const again = await reopen()
  stores.push(again)
  const auditCount = audit.append.mock.calls.length
  await again.restoreSkillVersion(id, restore, actor)
  await expect(again.restoreSkillVersion(id, { ...restore, requestId: randomUUID() }, actor)).rejects.toMatchObject({
    code: 'agent-changed',
  })
  await expect(again.saveProposal(id, pending.id, randomUUID(), actor)).rejects.toMatchObject({ code: 'agent-changed' })
  expect(again.learning(id)).toEqual(restored)
  expect(audit.append).toHaveBeenCalledTimes(auditCount)
  expect(JSON.stringify(audit.append.mock.calls)).not.toContain(original.content)
  expect(JSON.stringify(audit.append.mock.calls)).not.toContain(edited.content)
})

test('a restore queued behind another edit cannot overwrite it, even though the old version is still available', async () => {
  const { store } = await fixture()
  const skill = { id: randomUUID(), name: '周报方法', description: '整理周报时', content: '按时间排序' }
  const agent = (await store.create({ ...definition(), ownSkills: [skill] }, actor)).value
  const edit = (baseRevision: number, content: string) =>
    store.patch(agent.id, { requestId: randomUUID(), baseRevision, ownSkills: [{ ...skill, content }] }, actor)
  const second = (await edit(agent.revision, '按项目排序')).value
  const restore = { requestId: randomUUID(), skillId: skill.id, baseRevision: second.revision, version: 1 }
  const results = await Promise.allSettled([edit(second.revision, '先列待确认的问题'), store.restoreSkillVersion(agent.id, restore, actor)])
  expect(results).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { status: 409, code: 'agent-changed' } }])
  expect(store.learning(agent.id).histories).toMatchObject([
    {
      current: { version: 3, origin: 'manual', skill: { content: '先列待确认的问题' } },
      previous: [{ version: 2 }, { version: 1, skill }],
    },
  ])
})

test.each(['skill', 'agent'])('removing a %s removes its saved proposal, prior bodies, uses and ratings on disk', async target => {
  const { store, dataDir, open: reopen } = await fixture()
  const { id } = (await store.create(definition(), actor)).value
  const initial = await skillProposal(store, id, '旧版步骤应被删除')
  await store.saveProposal(id, initial.id, randomUUID(), actor)
  const current = store.get(id)
  const turn = {
    owner: id,
    sessionId: 'topic-pruned',
    runId: 'run-pruned',
    messageId: 'msg-pruned',
    name: current.ownSkills![0]!.name,
    bindings: store.skillBindings(id)!,
  }
  await store.skillUse(turn, 'apply', actor)
  const use = store.learning(id).histories[0]!.uses[0]!
  await store.assessSkillUse(
    id,
    { requestId: randomUUID(), useId: use.id, baseRevision: use.revision, assessment: 'passed' },
    actor,
    async () => {},
  )
  const changed = { ...current.ownSkills![0]!, content: '新版步骤也要被删除' }
  const { value: updated } = await store.patch(id, { requestId: randomUUID(), baseRevision: current.revision, ownSkills: [changed] }, actor)
  expect(store.learning(id).histories[0]!.uses).toMatchObject([{ version: 1, assessment: 'passed' }])
  if (target === 'skill') await store.patch(id, { requestId: randomUUID(), baseRevision: updated.revision, ownSkills: [] }, actor)
  else await store.remove(id, randomUUID(), actor)
  await store.close()
  const file = await readFile(join(dataDir, 'agents', 'custom.json'), 'utf8')
  for (const marker of [initial.content, changed.content, turn.sessionId, turn.runId, turn.messageId, initial.source.messageId!])
    expect(file).not.toContain(marker)
  const again = await reopen()
  stores.push(again)
  if (target === 'skill') {
    expect(again.learning(id).histories).toEqual([])
    expect(again.proposals(id)).toEqual([])
  } else expect(() => again.learning(id)).toThrow(expect.objectContaining({ code: 'agent-not-found' }))
})

test('binds the exact skill, compares reviewed tasks, and bounds the surviving versions and uses across restart', async () => {
  const { store, open: reopen } = await fixture()
  const skill = { id: randomUUID(), name: '发布检查', description: '发版前', content: '核对失败样本' }
  const { id } = (await store.create({ ...definition(), ownSkills: [skill] }, actor)).value
  const slot = { deviceId: 'dev_owner', requestId: randomUUID(), hash: '0'.repeat(64) }
  await store.reserveChat(id, slot, () => actor.authorize())
  await store.settleChat(id, slot, 'chat')
  const turn = (run: number) => ({
    owner: id,
    name: skill.name,
    sessionId: 'chat',
    runId: `run-${run}`,
    messageId: `message-${run}`,
    bindings: store.skillBindings(id)!,
  })
  const patch = (fields: Record<string, unknown>) =>
    store.patch(id, { requestId: randomUUID(), baseRevision: store.get(id).revision, ...fields }, actor)
  const rate = async (input: ReturnType<typeof turn>, assessment: 'passed' | 'reworked' | 'failed' | 'unrelated') => {
    await store.skillUse(input, 'apply', actor)
    const use = store.learning(id).histories[0]!.uses[0]!
    await store.assessSkillUse(
      id,
      { requestId: randomUUID(), baseRevision: use.revision, useId: use.id, assessment },
      actor,
      async () => {},
    )
  }
  const firstTurn = turn(0)
  await patch({ description: '更新说明' })
  await rate(firstTurn, 'reworked')
  await rate(turn(1), 'passed')
  await rate(turn(2), 'failed')
  await patch({ ownSkills: [{ ...skill, content: '核对失败样本和耗时' }] })
  await expect(store.skillUse(firstTurn, 'history', actor)).rejects.toMatchObject({ code: 'agent-changed' })
  await store.skillUse(turn(3), 'apply', actor)
  const firstId = store.learning(id).histories[0].uses[0].id
  expect(store.learningOverview().items[0]?.focusUse).toEqual({ kind: 'first-unrated', id: firstId })
  await rate(turn(4), 'passed')
  expect(store.learningOverview().items[0]?.transition).toBeUndefined()
  expect(store.learningOverview().items[0]?.focusUse).toEqual({ kind: 'first-unrated', id: firstId })
  await store.assessSkillUse(id, { requestId: randomUUID(), baseRevision: 1, useId: firstId, assessment: 'passed' }, actor, async () => {})
  expect(store.learningOverview().items[0]?.focusUse).toBeUndefined()
  await rate(turn(5), 'unrelated')
  expect((await store.skillUse(turn(6), 'history', actor)).firstPassDeltaPoints).toBeUndefined()
  const waiting = store.learningOverview().items[0]
  expect(waiting.previous).toBeUndefined()
  expect(waiting.transition).toEqual({ before: 'failed', after: 'passed' })
  expect(waiting.delta).toBeUndefined()
  expect((await store.skillUse(turn(6), 'history', actor)).reviewReason).toBeUndefined()
  expect(waiting.changed).toEqual(['content'])
  expect(JSON.stringify(waiting)).not.toContain('核对失败样本和耗时')
  await rate(turn(6), 'passed')
  const evidence = await store.skillUse(turn(7), 'history', actor)
  expect(evidence.firstPassDeltaPoints).toBe(67)
  expect(evidence.reviewReason).toBeUndefined()
  expect(store.learningOverview().items[0]?.transition).toBeUndefined()
  expect(store.learningOverview().items).toMatchObject([
    { owner: id, version: 2, uses: 4, rated: 3, passed: 3, delta: 67, previous: { version: 1, passed: 1, rated: 3 }, changed: ['content'] },
  ])
  expect(evidence.versions).toMatchObject([
    { rated: 3, passed: 3 },
    { rated: 3, passed: 1 },
  ])
  for (let run = 7; run < 35; run++) await store.skillUse(turn(run), 'apply', actor)
  expect(store.learning(id).histories[0]!.uses).toHaveLength(32)
  // The prior version still exists, but all of its uses have left the shared retention window.
  const expired = store.learningOverview().items[0]
  expect(expired.transition).toBeUndefined()
  expect(expired.previous).toBeUndefined()
  expect(expired.delta).toBeUndefined()
  await patch({ ownSkills: [{ ...skill, content: '核对超时' }] })
  await patch({ ownSkills: [{ ...skill, content: '核对超时和异常' }] })
  await store.close()
  const saved = await reopen()
  stores.push(saved)
  const { current, previous, uses } = saved.learning(id).histories[0]!
  expect([current, ...previous].map(item => item.version)).toEqual([4, 3, 2])
  expect(uses).toHaveLength(32)
  expect(uses.every(item => item.version === 2)).toBe(true)
  expect(uses.at(-1)?.messageId).toBe('message-3')
  await expect(
    saved.restoreSkillVersion(id, { requestId: randomUUID(), baseRevision: saved.get(id).revision, skillId: skill.id, version: 1 }, actor),
  ).rejects.toMatchObject({ code: 'agent-changed' })
})

test('recomputes self-checks after reopening or revising ratings, without disclosing the correction on apply', async () => {
  const { store, open: reopen } = await fixture()
  const skill = { id: randomUUID(), name: '交付检查', description: '交付前', content: '核对变更' }
  const { id } = (await store.create({ ...definition(), ownSkills: [skill] }, actor)).value
  const turn = (source: CustomAgents) => ({
    owner: id,
    name: skill.name,
    sessionId: 'main',
    runId: randomUUID(),
    messageId: randomUUID(),
    bindings: source.skillBindings(id)!,
  })
  const slot = { deviceId: 'dev_owner', requestId: randomUUID(), hash: '1'.repeat(64) }
  await store.reserveChat(id, slot, () => actor.authorize())
  await store.settleChat(id, slot, 'main')
  const note = '遗漏了导入数据检查'
  for (const assessment of ['failed', 'reworked', 'failed']) {
    const use = await store.skillUse(turn(store), 'apply', actor)
    expect(use.reviewReason).toBeUndefined()
    expect(use.feedbackAvailable).toBeUndefined()
    const useId = store.learning(id).histories[0].uses[0].id
    await store.assessSkillUse(
      id,
      {
        requestId: randomUUID(),
        useId,
        baseRevision: 1,
        assessment,
        correction: note,
      },
      actor,
      async () => {},
    )
  }
  await store.close()
  const saved = await reopen()
  stores.push(saved)
  const next = turn(saved)
  const applied = await saved.skillUse(next, 'apply', actor)
  expect(applied.reviewReason).toBe('failure')
  expect(applied.feedbackAvailable).toBe(true)
  expect(applied.latestCorrection).toBeUndefined()
  expect(saved.learningOverview().items[0]?.focusUse).toEqual({ kind: 'correction', id: saved.learning(id).histories[0].uses[1].id })
  const projection = JSON.stringify(saved.learningOverview())
  for (const text of [note, 'main', next.messageId, next.runId, skill.content]) expect(projection).not.toContain(text)
  expect(JSON.stringify(applied)).not.toContain(note)
  expect(await saved.skillUse(next, 'apply', actor)).toEqual(applied)
  const history = () => saved.skillUse(next, 'history', actor)
  expect((await history()).latestCorrection?.text).toBe(note)
  const other = await saved.skillUse({ ...turn(saved), sessionId: 'other' }, 'history', actor)
  expect(JSON.stringify(other)).not.toContain(note)
  const useId = saved.learning(id).histories[0].uses[1].id
  // Re-editing the reason on an older rework cannot redirect the failure link to a task that passed after changes.
  const rework = saved.learning(id).histories[0].uses[2]
  await saved.assessSkillUse(
    id,
    {
      requestId: randomUUID(),
      useId: rework.id,
      baseRevision: rework.revision,
      assessment: 'reworked',
      correction: '缺少步骤',
    },
    actor,
    async () => {},
  )
  expect(saved.learningOverview().items[0]?.focusUse).toBeUndefined()
  expect((await saved.skillUse(next, 'apply', actor)).feedbackAvailable).toBeUndefined()
  expect((await history()).latestCorrection?.text).toBe('缺少步骤')
  const revise = (baseRevision: number, assessment: 'reworked' | 'unrelated') =>
    saved.assessSkillUse(id, { requestId: randomUUID(), useId, baseRevision, assessment }, actor, async () => {})
  await revise(2, 'reworked')
  expect((await history()).reviewReason).toBe('rework')
  await revise(3, 'unrelated')
  expect((await history()).reviewReason).toBeUndefined()
  expect(saved.learningOverview().items).toMatchObject([
    { uses: 4, rated: 2, passed: 0, failed: 1, reworked: 1, focusUse: { kind: 'unrated' } },
  ])
  await revise(4, 'reworked')
  const different = await saved.skillUse({ ...turn(saved), sessionId: 'other' }, 'apply', actor)
  expect(different.reviewReason).toBe('rework')
  expect(different.feedbackAvailable).toBeUndefined()
  expect(JSON.stringify(different)).not.toContain(note)
  const replacement = { ...slot, requestId: randomUUID() }
  await saved.reserveChat(id, replacement, () => actor.authorize(), { sessionId: 'main', actor: actor.actor })
  expect(saved.learningOverview().items[0]?.focusUse).toBeUndefined()
  await saved.settleChat(id, replacement, 'other')
  expect(saved.learningOverview().items[0]?.focusUse).toBeUndefined()
})

test('corrections stay private to a skill version and chat; explicit history reads use human edit order, not turn order', async () => {
  const { store, open: reopen, audit, dataDir } = await fixture()
  const skill = { id: randomUUID(), name: '周报', description: '周五汇总', content: '列出进展' }
  const { id, revision } = (await store.create({ ...definition(), ownSkills: [skill] }, actor)).value
  const turn = {
    owner: id,
    sessionId: 'direct-1',
    runId: 'run-a',
    messageId: 'message-a',
    name: skill.name,
    bindings: store.skillBindings(id)!,
  }
  const definitionBefore = store.definitionHash(id)
  expect(store.memorySummary(id).hasSkillUses).toBeUndefined()
  await store.skillUse(turn, 'apply', actor)
  await store.skillUse({ ...turn, runId: 'run-b', messageId: 'message-b' }, 'apply', actor)
  const [b, a] = store.learning(id).histories[0]!.uses
  const rate = (useId: string, correction: string) =>
    store.assessSkillUse(id, { useId, baseRevision: 1, assessment: 'failed', correction, requestId: randomUUID() }, actor, async () => {})
  const older = '补充缺失的变更链接'
  const newest = '上次缺少负责人，核对后再提交'
  const known = 'private-unshaped-example'
  setKnownSecrets('test-learning', [known])
  try {
    await expect(rate(b!.id, '这是' + known)).rejects.toMatchObject({ code: 'agent-memory-secret' })
    expect(await readFile(join(dataDir, 'agents', 'custom.json'), 'utf8')).not.toContain(known)
  } finally {
    setKnownSecrets('test-learning', [])
  }
  await rate(b!.id, older)
  await rate(a!.id, newest)
  expect(store.definitionHash(id)).toEqual(definitionBefore)
  expect(store.memorySummary(id).hasSkillUses).toBe(true)
  expect(JSON.stringify(store.memorySummary(id))).not.toContain(newest)
  expect(JSON.stringify(audit.append.mock.calls)).not.toContain(newest)
  expect((await store.skillUse(turn, 'apply', actor)).latestCorrection).toBeUndefined()
  expect((await store.skillUse({ ...turn, sessionId: 'direct-2' }, 'history', actor)).latestCorrection).toBeUndefined()
  await store.close()
  const saved = await reopen()
  stores.push(saved)
  const evidence = async () => (await saved.skillUse(turn, 'history', actor)).latestCorrection
  expect(await evidence()).toMatchObject({ messageId: 'message-a', version: 1, text: newest, evidenceOnly: true })
  setKnownSecrets('test-learning', [newest])
  try {
    expect((await evidence())?.text).not.toContain(newest)
    expect(saved.learning(id).histories[0]!.uses[1]!.correction).not.toContain(newest)
  } finally {
    setKnownSecrets('test-learning', [])
  }
  await saved.assessSkillUse(id, { requestId: randomUUID(), baseRevision: 2, useId: a!.id, assessment: 'passed' }, actor, async () => {})
  expect(await evidence()).toMatchObject({ messageId: 'message-b', text: older })
  expect(await readFile(join(dataDir, 'agents', 'custom.json'), 'utf8')).not.toContain(newest)
  await saved.patch(id, { requestId: randomUUID(), baseRevision: revision, ownSkills: [{ ...skill, content: '列出进展与负责人' }] }, actor)
  expect((await saved.skillUse({ ...turn, bindings: saved.skillBindings(id)! }, 'history', actor)).latestCorrection).toBeUndefined()
  // A clear narrows what can be shared and must still remove the text if the audit sink is down.
  audit.append.mockRejectedValueOnce(new Error('audit down'))
  const cleared = await saved.assessSkillUse(
    id,
    { requestId: randomUUID(), baseRevision: 2, useId: b!.id, assessment: null },
    actor,
    async () => {},
  )
  expect(cleared.audited).toBe(false)
  expect(saved.learning(id).histories[0]!.uses[0]!.assessment).toBeUndefined()
  expect(await readFile(join(dataDir, 'agents', 'custom.json'), 'utf8')).not.toContain(older)
})

test('a failed audit never publishes a use, assessment or restore, and the same requests can be retried', async () => {
  const { store, audit, dataDir } = await fixture()
  const skill = { id: randomUUID(), name: '周报方法', description: '整理周报时', content: '按时间排序' }
  const { id, revision } = (await store.create({ ...definition(), ownSkills: [skill] }, actor)).value
  const turn = { owner: id, sessionId: 'topic-1', runId: 'run-1', messageId: 'msg-1', name: skill.name, bindings: store.skillBindings(id)! }
  const checkDenied = async (attempt: () => Promise<unknown>) => {
    const path = join(dataDir, 'agents', 'custom.json')
    const before = await readFile(path, 'utf8')
    const view = store.learning(id)
    audit.append.mockRejectedValueOnce(new Error('audit unavailable'))
    await expect(attempt()).rejects.toThrow('audit unavailable')
    expect(store.learning(id)).toEqual(view)
    expect(await readFile(path, 'utf8')).toBe(before)
  }
  await checkDenied(() => store.skillUse(turn, 'history', actor))
  const apply = () => store.skillUse(turn, 'apply', actor)
  await checkDenied(apply)
  await apply()
  await apply()
  const uses = store.learning(id).histories[0]!.uses
  expect(uses).toHaveLength(1)
  const rate = { requestId: randomUUID(), useId: uses[0]!.id, baseRevision: uses[0]!.revision, assessment: 'reworked' }
  await checkDenied(() => store.assessSkillUse(id, rate, actor, async () => {}))
  await store.assessSkillUse(id, rate, actor, async () => {})
  const { value: updated } = await store.patch(
    id,
    { requestId: randomUUID(), baseRevision: revision, ownSkills: [{ ...skill, content: '按项目排序' }] },
    actor,
  )
  const restore = { requestId: randomUUID(), baseRevision: updated.revision, skillId: skill.id, version: 1 }
  await checkDenied(() => store.restoreSkillVersion(id, restore, actor))
  await store.restoreSkillVersion(id, restore, actor)
  await expect(store.skillUse(turn, 'apply', actor)).rejects.toMatchObject({ code: 'agent-changed' })
  const evidence = await store.skillUse({ ...turn, bindings: store.skillBindings(id)! }, 'history', actor)
  expect(evidence.firstPassDeltaPoints).toBeUndefined()
  expect(evidence.versions[0]?.changed).toEqual(['content'])
  expect(evidence.versions).toMatchObject([
    { version: 3, rated: 0 },
    { version: 2, rated: 0 },
    { version: 1, rated: 1, reworked: 1 },
  ])
  expect(evidence.recent).toMatchObject([{ version: 1, assessment: 'reworked' }])
  expect(JSON.stringify(evidence)).not.toContain(skill.content)
})

test('pinning and unpinning an Agent persists pinnedAt across reloads without mutating its run definition', async () => {
  const { store, open: reopen } = await fixture()
  const created = (await store.create(definition(), actor)).value
  const before = store.definitionHash(created.id)
  expect(created.pinnedAt).toBeUndefined()

  const pinned = await store.patch(created.id, { requestId: randomUUID(), baseRevision: created.revision, pinned: true }, actor)
  expect(pinned.value.pinnedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
  expect(store.definitionHash(created.id)).toBe(before)

  // Re-pinning an already pinned Agent preserves the original pinnedAt ordering stamp.
  const firstStamp = pinned.value.pinnedAt
  const repinned = await store.patch(created.id, { requestId: randomUUID(), baseRevision: pinned.value.revision, pinned: true }, actor)
  expect(repinned.value.pinnedAt).toBe(firstStamp)

  await store.close()
  const reloaded = await reopen()
  stores.push(reloaded)
  expect(reloaded.get(created.id).pinnedAt).toBe(firstStamp)

  const unpinned = await reloaded.patch(
    created.id,
    { requestId: randomUUID(), baseRevision: reloaded.get(created.id).revision, pinned: false },
    actor,
  )
  expect(unpinned.value.pinnedAt).toBeUndefined()
})

const POWERS = ['canDispatchCode', 'canConsultAgents', 'canConsultLocalAgents', 'canSearchWeb', 'canUseGitHub'] as const
const powersOf = (agent: object) => POWERS.filter(key => (agent as Record<string, unknown>)[key] === true)
const APP = { nativeApp: true }

test('a phone app’s request that names no capability gets the defaults of a blank creation page, within what its Harness can use', async () => {
  const harnesses: Record<string, HarnessInfo> = {
    standard: { ...testHarness('standard', { kind: 'builtin' }), skills: 'native' },
    gateway: { ...testHarness('gateway'), skills: 'server' },
    plain: testHarness('plain'),
  }
  const { store, audit, open: reopen } = await fixture({ harnessInfo: id => harnesses[id] })
  const make = async (extra: object = {}) => (await store.create({ ...definition(), ...extra } as CustomAgentCreate, actor, APP)).value
  const blank = await make()
  expect(powersOf(blank)).toEqual([...POWERS])
  // Nothing that lets others in, and no repository to read without asking, is ever a default.
  for (const key of [
    'useOwnPermissionsForConsultations',
    'canReadProjectSessionsExternally',
    'canConsultDeepSeek',
    'githubRepos',
    'wakeOn',
  ])
    expect(blank).not.toHaveProperty(key)
  expect(powersOf(await make({ harnessId: 'gateway' }))).toEqual([...POWERS])
  expect(powersOf(await make({ harnessId: 'plain' }))).toEqual(['canUseGitHub'])
  expect(powersOf(await make({ mode: 'chat' }))).toEqual([])
  expect(powersOf(await make({ harnessId: 'not-installed' }))).toEqual([])
  // An entry for an Agent on another computer has no powers here, and still is not refused for asking for none.
  const elsewhere = await make({ workComputer: { hostId: 'a'.repeat(52), agentId: 'agt_00000000-0000-4000-8000-000000000000' } })
  expect(powersOf(elsewhere)).toEqual([])

  // The defaults are a grant like any other: no record, no Agent.
  audit.append.mockRejectedValueOnce(new Error('audit down'))
  const count = store.list().length
  await expect(make()).rejects.toThrow('audit down')
  expect(store.list()).toHaveLength(count)

  await store.close()
  const again = await reopen()
  stores.push(again)
  expect(powersOf(again.get(blank.id))).toEqual([...POWERS])
})

test('a switch left out is off for every caller but a phone app, whatever the Harness can use', async () => {
  const harnesses: Record<string, HarnessInfo> = {
    standard: { ...testHarness('standard', { kind: 'builtin' }), skills: 'native' },
    gateway: { ...testHarness('gateway'), skills: 'server' },
    plain: testHarness('plain'),
  }
  const { store } = await fixture({ harnessInfo: id => harnesses[id] })
  // A page loaded before this Host was upgraded leaves out each switch the person turned off.
  for (const extra of [{}, { harnessId: 'gateway' }, { harnessId: 'plain' }, { mode: 'chat' }, { templateId: 'research' }]) {
    const body = { ...definition(), ...extra } as CustomAgentCreate
    expect(powersOf((await store.create(body, actor)).value)).toEqual([])
    expect(powersOf((await store.create({ ...body, requestId: randomUUID() }, actor, { nativeApp: false })).value)).toEqual([])
  }
})

describe.each([
  ['a phone app', true],
  ['any other caller', false],
])('from %s', (_name, nativeApp) =>
  test.each([
    [{ canDispatchCode: false }, []],
    [{ canConsultAgents: false }, []],
    [{ canSearchWeb: false }, []],
    [{ canUseGitHub: false }, []],
    [{ canDispatchCode: false, canConsultAgents: false, canSearchWeb: false, canUseGitHub: false }, []],
    [{ canDispatchCode: true }, ['canDispatchCode']],
    [{ canSearchWeb: true, canUseGitHub: false }, ['canSearchWeb']],
    [{ canConsultAgents: true, canConsultLocalAgents: true }, ['canConsultAgents', 'canConsultLocalAgents']],
    [{ useOwnPermissionsForConsultations: false }, []],
    [{ canReadProjectSessionsExternally: false }, []],
    [{ githubRepos: ['octo-org/example'] }, []],
  ])('a create request that says %o is taken as sent', async (sent, expected) => {
    const { store } = await fixture()
    expect(powersOf((await store.create({ ...definition(), ...sent }, actor, { nativeApp })).value)).toEqual(expected)
  }),
)

test('the defaults do not change what a retry sends, and a wake event still needs GitHub named with its repository', async () => {
  const { store } = await fixture()
  const body = definition()
  const first = (await store.create(body, actor, APP)).value
  expect((await store.create({ ...body }, actor, APP)).value.id).toBe(first.id)
  expect(store.list()).toHaveLength(1)
  await expect(store.create({ ...definition(), wakeOn: { ciFailed: true } }, actor, APP)).rejects.toMatchObject({
    code: 'agent-wake-needs-github',
  })
})

test('importing a file grants nothing, whatever a new Agent gets', async () => {
  const { store } = await fixture()
  const source = (await store.create({ ...definition(), templateId: 'research' }, actor, APP)).value
  expect(powersOf(source)).toEqual([...POWERS])
  const { file } = store.exportFile(source.id, [])
  expect(JSON.stringify(file)).not.toContain('templateId')
  const copy = (await store.importAgent({ requestId: randomUUID(), file, schedules: 0 }, actor)).value
  expect(powersOf(copy)).toEqual([])
  expect(copy).not.toHaveProperty('templateId')
})

test('an Agent keeps the template it came from through edits and restarts, outside its schedules’ basis', async () => {
  const { store, dataDir, open: reopen } = await fixture()
  const plain = (await store.create(definition(), actor)).value
  expect(plain).not.toHaveProperty('templateId')
  const agent = (await store.create({ ...definition(), templateId: 'pr-review' }, actor)).value
  expect(agent.templateId).toBe('pr-review')
  const edited = (
    await store.patch(agent.id, { requestId: randomUUID(), baseRevision: agent.revision, description: '只看安全问题' }, actor)
  ).value
  expect(edited).toMatchObject({ description: '只看安全问题', templateId: 'pr-review' })
  // A patch cannot name one, and an ID this Host does not know creates nothing.
  expect(() =>
    store.patch(agent.id, { requestId: randomUUID(), baseRevision: edited.revision, templateId: 'research' } as never, actor),
  ).toThrow()
  for (const templateId of ['unknown', '', '../research', 'x'.repeat(200)])
    expect(() => store.create({ ...definition(), templateId } as never, actor)).toThrow()
  expect(store.list()).toHaveLength(2)

  const hash = store.definitionHash(agent.id)
  await store.close()
  const path = join(dataDir, 'agents/custom.json')
  const disk = JSON.parse(await readFile(path, 'utf8')) as { agents: { id: string; templateId?: string }[] }
  // A template a later version adds or drops must not make the whole store unreadable.
  disk.agents.find(item => item.id === agent.id)!.templateId = 'retired-template'
  await writeFile(path, JSON.stringify(disk))
  const again = await reopen()
  stores.push(again)
  expect(again.get(agent.id).templateId).toBe('retired-template')
  expect(again.definitionHash(agent.id)).toBe(hash)
})

test('a first chat is the one the first message started, until another follows it', async () => {
  const { store } = await fixture()
  const agent = (await store.create(definition(), actor)).value
  const first = { deviceId: 'dev_owner', requestId: randomUUID(), hash: 'a'.repeat(64) }
  expect(store.isFirstChat(agent.id)).toBe(false)
  await store.reserveChat(agent.id, first, () => {})
  expect(store.isFirstChat(agent.id)).toBe(true)
  // A start that never began leaves the Agent as new as it was.
  await store.settleChat(agent.id, first)
  const next = { ...first, requestId: randomUUID() }
  await store.reserveChat(agent.id, next, () => {})
  expect(store.isFirstChat(agent.id)).toBe(true)
  await store.settleChat(agent.id, next, 'task-1')
  expect(store.isFirstChat(agent.id)).toBe(false)
  expect(store.isFirstChat(agent.id, 'task-1')).toBe(true)
  expect(store.isFirstChat(agent.id, 'task-2')).toBe(false)
  // The chat's home moved: the message that finds out starts another one, which is nobody's first.
  await store.reserveChat(agent.id, { ...first, requestId: randomUUID() }, () => {}, { sessionId: 'task-1', actor: actor.actor })
  expect(store.isFirstChat(agent.id)).toBe(false)
  expect(store.isFirstChat('agt_00000000-0000-4000-8000-000000000000')).toBe(false)
})

test('the first-reply guidance says whose words it is, stands apart from the person’s, and is absent unless asked for', () => {
  const brief = {
    identity: true,
    agentName: '小助',
    engineName: 'Codex',
    instructions: 'OWNER INSTRUCTIONS',
    memories: [
      { id: 'mem_1', content: 'OWN MEMORY', revision: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      {
        id: 'mem_2',
        content: 'IMPORTED MEMORY',
        revision: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        imported: { origin: 'user' as const, external: true, savedAt: '2026-01-01T00:00:00.000Z' },
      },
    ],
    skillNames: [],
  }
  expect(FIRST_REPLY_GUIDANCE).toContain('由 Latch 添加，不是用户说的话')
  expect(FIRST_REPLY_GUIDANCE).toContain('只用于你给用户的第一条回复，之后不再适用')
  expect(FIRST_REPLY_GUIDANCE).toContain('权限、审批和确认的规则都不变')
  const system = privateInstructions({ ...brief, firstReply: true })
  // After the owner's instructions and before the memories: never under a heading that says whose words those are.
  const order = ['OWNER INSTRUCTIONS', FIRST_REPLY_GUIDANCE, 'OWN MEMORY', 'IMPORTED MEMORY'].map(text => system.indexOf(text))
  expect(order.every(at => at >= 0)).toBe(true)
  expect(order).toEqual(order.toSorted((a, b) => a - b))
  const { segments } = firstTurnBrief({ ...brief, firstReply: true })!
  expect(segments.filter(segment => segment.text === FIRST_REPLY_GUIDANCE)).toEqual([{ source: 'latch', text: FIRST_REPLY_GUIDANCE }])
  expect(segments.at(-1)).toEqual({ source: 'material', text: 'IMPORTED MEMORY' })
  expect(privateInstructions(brief)).not.toContain('第一次回复的指引')
  expect(JSON.stringify(firstTurnBrief(brief))).not.toContain('第一次回复的指引')
})
