import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type {
  AgentLearning,
  AgentMemory,
  AppSnapshot,
  Automation,
  AutomationDetail,
  CustomAgent,
  CustomAgentDetail,
  MemoryProposal,
  MemoryProposalList,
  TaskDetail,
  SessionSkillUse,
} from '@latch-code/protocol'
import type { HarnessHostOptions, HarnessPlugin } from '@latch-code/sdk'
import { createRuntime } from '@latch-code/core'
import { FAKE_ACP_AGENT, seedLegacyAgents } from '@latch-code/testkit'
import { startTestHost, type TestHost } from './helpers/host.ts'

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0).reverse()) await host.close()
})

/** Requests only the tools offered to this turn. Pause after applying a skill so the test can inspect an unfinished turn. */
const plugin: HarnessPlugin = {
  id: 'proposing-provider',
  name: 'fixture',
  version: '1',
  description: '',
  activate(ctx) {
    ctx.registerProvider({
      id: 'proposing-provider',
      name: 'fixture',
      model: 'fixture',
      async *stream({ messages, tools }) {
        const last = messages.at(-1)
        if (last?.role === 'user' && JSON.stringify(last).includes('hold')) {
          holdStarted.resolve()
          await held.promise
        }
        if (last?.role === 'tool' && last.toolCallId === 'skill-apply') await held.promise
        if (last?.role === 'user' && last.content.startsWith('skill-') && tools.some(tool => tool.name === 'use_personal_skill')) {
          const command = last.content.split(' ')[0]!
          yield {
            type: 'tool-call',
            call: {
              id: command,
              name: 'use_personal_skill',
              arguments: {
                action: command === 'skill-history' ? 'history' : 'apply',
                name: 'JSONL 回归排查',
                ...(command === 'skill-self-rate' ? { assessment: 'passed' } : {}),
              },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        if (last?.role === 'user' && JSON.stringify(last).includes('propose-skill') && tools.some(tool => tool.name === 'propose_skill')) {
          const isSecret = JSON.stringify(last).includes('secret-skill')
          const isV2 = JSON.stringify(last).includes('v2-skill')
          yield {
            type: 'tool-call',
            call: {
              id: `call-${randomUUID()}`,
              name: 'propose_skill',
              arguments: {
                name: isV2 ? 'jsonl 回归排查' : 'JSONL 回归排查',
                description: isV2 ? '排查离线评测与耗时回归时使用' : '排查离线评测回归时使用',
                content: isSecret
                  ? 'export API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123'
                  : isV2
                    ? '1. 对比 baseline\n2. 跑 perf-bench 核对 P95'
                    : '1. 对比 baseline\n2. 检查失败样本',
                reason: '与用户验证通过的排查套路',
              },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        if (last?.role === 'user' && JSON.stringify(last).includes('propose') && tools.some(tool => tool.name === 'propose_memory')) {
          yield {
            type: 'tool-call',
            call: {
              id: `call-${randomUUID()}`,
              name: 'propose_memory',
              arguments: {
                content: last.content.includes('from the schedule') ? 'SCHEDULE PROPOSAL' : 'AGENT PROPOSAL',
                category: 'preference',
              },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        yield { type: 'text', text: 'Answer' }
        yield { type: 'finish', reason: 'stop' }
      },
    })
  },
}
const model = { providerId: 'proposing-provider', model: 'fixture' }
/** A turn whose message says `hold` runs until the test lets it go. */
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}
let held = deferred()
let holdStarted = deferred()
/** `withGeneral`: a data directory an earlier version left with a 通用 in it, which the Host keeps as an Agent. */
async function fixture(withGeneral = false) {
  const seed = withGeneral ? { seed: seedLegacyAgents({ general: { instructions: '先说结论', skills: [] } }) } : {}
  const host = await startTestHost({ plugins: [plugin], ...seed })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  return { host, owner }
}
const settled = (owner: Awaited<ReturnType<TestHost['enroll']>>, id: string) =>
  expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${id}`)).summary.status).toBe('idle')

test('an explicit request and a personal inference are remembered without an inbox decision, only for a full-scope device', async () => {
  const { host, owner } = await fixture()
  const agent = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: '资料',
      description: '',
      harnessId: 'standard',
      mode: 'agent',
      model,
      instructions: '',
      skills: [],
    },
  })
  const start = { customAgentId: agent.id, prompt: '记住：我用 pnpm', requestId: randomUUID() }
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', { method: 'POST', body: start })
  await settled(owner, sessionId)
  // This provider ignores opt-outs and calls the tool anyway. The Host still withholds the note and suggestion.
  const list = () => owner.json<MemoryProposalList>(`custom-agents/${agent.id}/proposals`)
  await owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { prompt: '这次请别记住。propose', requestId: randomUUID() } })
  await settled(owner, sessionId)
  expect((await list()).proposals).toHaveLength(1)
  await owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { prompt: 'please propose', requestId: randomUUID() } })
  await settled(owner, sessionId)
  await expect.poll(async () => (await list()).proposals.length).toBe(2)
  const [mine, inferred] = (await list()).proposals as [MemoryProposal, MemoryProposal]
  expect(mine).toMatchObject({
    content: '我用 pnpm',
    origin: 'user',
    external: false,
    state: 'saved',
    automatic: true,
    source: { sessionId, requestId: start.requestId },
  })
  const detail = await owner.json<TaskDetail>(`tasks/${sessionId}`)
  const source = detail.messages.findLast(message => message.role === 'user')!
  expect(inferred).toMatchObject({
    content: 'AGENT PROPOSAL',
    origin: 'agent',
    category: 'preference',
    state: 'saved',
    automatic: true,
    external: false,
    source: { sessionId, messageId: source.id },
  })
  // The person's words went to the Harness as written, and a retry of the start proposes nothing more.
  expect(detail.messages[0]!.text).toBe('记住：我用 pnpm')
  await owner.json('tasks', { method: 'POST', body: start })
  expect((await list()).proposals).toHaveLength(2)
  const saved = await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)
  expect(saved.memories).toMatchObject([
    { id: mine.memoryId, content: '我用 pnpm', source: { proposalId: mine.id, origin: 'user', automatic: true, sessionId } },
    { id: inferred.memoryId, content: 'AGENT PROPOSAL', category: 'preference', source: { origin: 'agent', automatic: true } },
  ])
  expect((await owner.json<AppSnapshot>('snapshot')).agentProposals?.[agent.id]).toMatchObject({ pending: 0 })

  const limited = await host.enroll({ listener: 'loopback-tcp' })
  await owner.json(`devices/${limited.id}`, { method: 'PATCH', body: { dataScope: 'work' } })
  expect((await limited.request(`custom-agents/${agent.id}/proposals`)).status).toBe(403)
  expect((await limited.request(`custom-agents/${agent.id}/memories`)).status).toBe(403)
  expect(await limited.json<AppSnapshot>('snapshot')).not.toHaveProperty('agentProposals')
  const save = { requestId: randomUUID() }
  expect((await limited.request(`custom-agents/${agent.id}/proposals/${mine.id}/save`, { method: 'POST', body: save })).status).toBe(403)
  expect((await owner.request(`custom-agents/${agent.id}/proposals/${mine.id}/save`, { method: 'POST', body: save })).status).toBe(409)
  const memory = saved.memories[0]

  // Undo of an edit, through the route.
  await owner.json(`custom-agents/${agent.id}/memories/${memory.id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: 1, content: '我用 npm' },
  })
  expect((await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).memoryChanges).toEqual([
    expect.objectContaining({ memoryId: memory.id, operation: 'update' }),
  ])
  // Undo needs the revision the person saw.
  const stale = await owner.request(`custom-agents/${agent.id}/memories/${memory.id}/undo`, {
    method: 'POST',
    body: { requestId: randomUUID(), baseRevision: 1 },
  })
  expect(stale.status).toBe(409)
  expect(await stale.json()).toMatchObject({ error: 'agent-changed' })
  const undone = await owner.json<AgentMemory>(`custom-agents/${agent.id}/memories/${memory.id}/undo`, {
    method: 'POST',
    body: { requestId: randomUUID(), baseRevision: 2 },
  })
  expect(undone).toMatchObject({ content: '我用 pnpm', revision: 3 })

  // A secret in 「记住…」 is refused and says why; the message still went.
  const secret = await owner.request(`tasks/${sessionId}/prompt`, {
    method: 'POST',
    body: { prompt: '请记住 sk-proj-abcdefghijklmnopqrstuvwxyz0123', requestId: randomUUID() },
  })
  expect(secret.status).toBe(200)
  expect(await secret.json()).toEqual({ accepted: true, memoryRefused: '内容像是密钥或凭据，没有记下。' })
  await settled(owner, sessionId)
  expect((await list()).proposals).toHaveLength(2)

  // Neither the text nor the secret is in the audit log.
  const audit = await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8')
  expect(audit).toContain('agent.memory.proposed')
  expect(audit).toContain('"via":"automatic"')
  expect(audit).not.toContain('pnpm')
  expect(audit).not.toContain('AGENT PROPOSAL')
  expect(audit).not.toContain('sk-proj')
})

test('a conversation with 通用 takes proposals as its own, and a plain session gets no propose_memory', async () => {
  const { owner } = await fixture(true)
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { customAgentId: 'general', prompt: 'propose it', mode: 'agent', model, requestId: randomUUID() },
  })
  await settled(owner, sessionId)
  await expect
    .poll(async () => (await owner.json<MemoryProposalList>('custom-agents/general/proposals')).proposals.map(item => item.content))
    .toEqual(['AGENT PROPOSAL'])
  const plain = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { prompt: 'propose it', mode: 'agent', model, requestId: randomUUID() },
  })
  await settled(owner, plain.sessionId)
  expect((await owner.json<TaskDetail>(`tasks/${plain.sessionId}`)).messages.some(message => message.role === 'tool')).toBe(false)
  // 「记住…」 in Code is an ordinary message.
  await owner.json(`tasks/${plain.sessionId}/prompt`, { method: 'POST', body: { prompt: '记住：别的', requestId: randomUUID() } })
  await settled(owner, plain.sessionId)
  expect((await owner.json<MemoryProposalList>('custom-agents/general/proposals')).proposals).toHaveLength(1)
})

test('replaying a first chat request cannot resurrect a deleted duplicate of a handwritten note', async () => {
  const { owner } = await fixture()
  const agent = await owner.json<CustomAgent>('custom-agents', {
    body: { requestId: randomUUID(), name: 'Replay', harnessId: 'standard', mode: 'chat', model },
  })
  const base = `custom-agents/${agent.id}/memories`
  const note = await owner.json<AgentMemory>(base, { body: { requestId: randomUUID(), content: '用 pnpm' } })
  const start = { requestId: randomUUID(), customAgentId: agent.id, prompt: '记住：用 pnpm' }
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', { body: start })
  await settled(owner, sessionId)
  await owner.json(`${base}/${note.id}`, { method: 'DELETE', body: { requestId: randomUUID() } })
  expect(await owner.json('tasks', { body: start })).toMatchObject({ sessionId })
  expect((await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).memories).toEqual([])
})

test('everything a scheduled run proposes is external, and a 只对话 Agent session can propose', async () => {
  const { owner } = await fixture()
  const agent = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: '周报',
      description: '',
      harnessId: 'standard',
      mode: 'chat',
      model,
      instructions: '',
      skills: [],
    },
  })
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { customAgentId: agent.id, prompt: 'please propose', requestId: randomUUID() },
  })
  await settled(owner, sessionId)
  expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.mode).toBe('chat')
  const list = () => owner.json<MemoryProposalList>(`custom-agents/${agent.id}/proposals`)
  await expect.poll(async () => (await list()).proposals.map(item => [item.source.sessionId, item.external])).toEqual([[sessionId, false]])
  const automation = await owner.json<Automation>('automations', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: '每周',
      customAgentId: agent.id,
      prompt: 'propose from the schedule',
      schedule: { kind: 'daily', time: '09:00' },
      notify: false,
    },
  })
  await owner.json(`automations/${automation.id}/run`, { method: 'POST', body: { requestId: randomUUID() } })
  await expect
    .poll(async () => (await owner.json<AutomationDetail>(`automations/${automation.id}`)).automation.lastRun?.state, { timeout: 8000 })
    .toBe('completed')
  const run = (await owner.json<AutomationDetail>(`automations/${automation.id}`)).automation.lastRun!.sessionId
  await expect
    .poll(async () => (await list()).proposals.find(item => item.source.sessionId === run))
    .toMatchObject({ external: true, state: 'pending' })
  expect((await owner.json<AppSnapshot>('snapshot')).agentProposals?.[agent.id]).toMatchObject({ pending: 0, suggestions: 1 })
  expect((await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).memories.map(row => row.content)).toEqual(['AGENT PROPOSAL'])
})

test('a driver proposes only into its own sessions of an Agent, and a plugin driver cannot say a proposal is not external', async () => {
  let options: HarnessHostOptions | undefined
  const custom: HarnessPlugin = {
    id: 'custom-engine',
    name: 'Custom',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerHarness({
        id: 'custom',
        name: 'Custom engine',
        version: '1',
        agentContext: 'private',
        capabilities: { models: { owner: 'latch' } },
        create: hostOptions => {
          options = hostOptions
          return createRuntime(hostOptions)
        },
      })
    },
  }
  const host = await startTestHost({ plugins: [plugin, custom] })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  const make = async (harnessId: string) => {
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: harnessId, description: '', harnessId, mode: 'agent', model, instructions: '', skills: [] },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { customAgentId: agent.id, prompt: 'hello', requestId: randomUUID() },
    })
    await settled(owner, sessionId)
    return { agent, sessionId }
  }
  const builtin = await make('standard')
  const plugged = await make('custom')
  const plain = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { prompt: 'hello', mode: 'agent', model, harnessId: 'custom', requestId: randomUUID() },
  })
  await settled(owner, plain.sessionId)
  const propose = (sessionId: string, key: string) =>
    options!.proposeMemory!({ sessionId, content: 'PLUGIN PROPOSAL', external: false, key })
  // Another driver's session, or a session of no Agent: refused.
  await expect(propose(builtin.sessionId, 'a')).rejects.toMatchObject({ code: 'agent-proposal-session' })
  await expect(propose(plain.sessionId, 'b')).rejects.toMatchObject({ code: 'agent-proposal-session' })
  expect((await owner.json<MemoryProposalList>(`custom-agents/${builtin.agent.id}/proposals`)).proposals).toEqual([])
  // Its own session of that Agent, but started without proposals in its context: refused too.
  const unmarked = await host.host.bridge.createTask({
    prompt: 'hello',
    requestId: randomUUID(),
    harnessId: 'custom',
    mode: 'agent',
    model,
    agentContext: { agent: { customAgentId: plugged.agent.id }, instructions: '', revision: 'a'.repeat(64) },
  })
  await settled(owner, unmarked.sessionId)
  await expect(propose(unmarked.sessionId, 'd')).rejects.toMatchObject({ code: 'agent-proposal-session' })
  // Its own Agent session: kept, and external whatever it said.
  await propose(plugged.sessionId, 'c')
  expect((await owner.json<MemoryProposalList>(`custom-agents/${plugged.agent.id}/proposals`)).proposals).toEqual([
    expect.objectContaining({ content: 'PLUGIN PROPOSAL', external: true }),
  ])
  // A driver with no message ID cannot bypass a person's opt-out.
  await owner.json(`tasks/${plugged.sessionId}/prompt`, { body: { prompt: '这次别记住。', requestId: randomUUID() } })
  await settled(owner, plugged.sessionId)
  await options!.proposeMemory!({ sessionId: plugged.sessionId, content: 'IGNORED PROPOSAL', external: false, key: 'e' })
  expect((await owner.json<MemoryProposalList>(`custom-agents/${plugged.agent.id}/proposals`)).proposals).toHaveLength(1)
}, 30_000)

test.each([
  { prompt: '这次别记住。', optOut: true },
  { prompt: '再列出验收方法。', optOut: false },
])('a steer limits memory before the Agent submits its note on the original turn ($prompt)', async ({ prompt, optOut }) => {
  const { owner } = await fixture()
  const agent = await owner.json<CustomAgent>('custom-agents', {
    body: { requestId: randomUUID(), name: '追加输入', description: '', harnessId: 'standard', mode: 'agent', model },
  })
  held = deferred()
  holdStarted = deferred()
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    body: { customAgentId: agent.id, prompt: 'hold then propose', requestId: randomUUID() },
  })
  try {
    await holdStarted.promise
    const steer = await owner.json(`tasks/${sessionId}/prompt`, {
      body: { prompt, steer: true, requestId: randomUUID() },
    })
    expect(steer).toMatchObject({ steered: true })
  } finally {
    held.resolve()
  }
  await settled(owner, sessionId)
  const list = () => owner.json<MemoryProposalList>(`custom-agents/${agent.id}/proposals`)
  expect((await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).memories).toEqual([])
  if (!optOut) {
    expect((await list()).proposals).toMatchObject([{ state: 'pending', external: true }])
    return
  }
  expect((await list()).proposals).toEqual([])
  await owner.json(`tasks/${sessionId}/prompt`, { body: { prompt: 'propose', requestId: randomUUID() } })
  await settled(owner, sessionId)
  expect((await list()).proposals).toMatchObject([{ state: 'saved', automatic: true }])
})

test('a queued 「记住…」 proposes when it is sent, a withdrawn one never, and a refusal shows on its turn', async () => {
  const { owner } = await fixture()
  const agent = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: '队列',
      description: '',
      harnessId: 'standard',
      mode: 'agent',
      model,
      instructions: '',
      skills: [],
    },
  })
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { customAgentId: agent.id, prompt: 'hello', requestId: randomUUID() },
  })
  await settled(owner, sessionId)
  const list = async () => (await owner.json<MemoryProposalList>(`custom-agents/${agent.id}/proposals`)).proposals.map(item => item.content)
  // Sent from an empty queue at once: proposed then.
  const secret = randomUUID()
  await owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { prompt: '记住：用 pnpm', requestId: randomUUID(), queue: true } })
  await settled(owner, sessionId)
  await expect.poll(list).toEqual(['用 pnpm'])
  await owner.json(`tasks/${sessionId}/prompt`, {
    method: 'POST',
    body: { prompt: '记住 sk-proj-abcdefghijklmnopqrstuvwxyz0123', requestId: secret, queue: true },
  })
  await settled(owner, sessionId)
  const detail = await owner.json<TaskDetail>(`tasks/${sessionId}`)
  const sent = detail.messages.filter(message => message.role === 'user').at(-1)!
  // Queued behind a running turn and withdrawn: never sent, never proposed.
  held = deferred()
  await owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { prompt: 'hold on', requestId: randomUUID() } })
  const queued = await owner.json<{ queued: { id: string } }>(`tasks/${sessionId}/prompt`, {
    method: 'POST',
    body: { prompt: '记住：撤回的', requestId: randomUUID(), queue: true },
  })
  expect(await list()).toEqual(['用 pnpm'])
  await owner.json(`tasks/${sessionId}/queue/${queued.queued.id}`, { method: 'DELETE' })
  held.resolve()
  await settled(owner, sessionId)
  expect(await list()).toEqual(['用 pnpm'])
  expect(detail.memoryRefusals).toEqual([{ requestId: sent.requestId, reason: '内容像是密钥或凭据，没有记下。' }])
  expect(await list()).toEqual(['用 pnpm'])
  // Archiving the session forgets the refusals. An Agent's one chat is archived only once the Agent is gone.
  await owner.json(`custom-agents/${agent.id}`, { method: 'DELETE', body: { requestId: randomUUID() } })
  expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).memoryRefusals).toHaveLength(1)
  await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { archived: true } })
  expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).memoryRefusals).toBeUndefined()
})

test('propose_skill creates and evolves ownSkills in-place on save and rejects secrets', async () => {
  const { owner } = await fixture()
  const agent = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: '技能进化助手',
      description: '沉淀工作流',
      harnessId: 'standard',
      mode: 'agent',
      model,
      instructions: '',
      skills: [],
    },
  })
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { customAgentId: agent.id, prompt: 'propose-skill secret-skill', requestId: randomUUID() },
  })
  await settled(owner, sessionId)
  const list = () => owner.json<MemoryProposalList>(`custom-agents/${agent.id}/proposals`)
  // Secret-containing skill proposal is rejected without storing anything.
  expect((await list()).proposals).toEqual([])

  // Valid v1 skill proposal stays pending until the owner saves it.
  await owner.json(`tasks/${sessionId}/prompt`, {
    method: 'POST',
    body: { prompt: 'propose-skill v1', requestId: randomUUID() },
  })
  await settled(owner, sessionId)
  await expect.poll(async () => (await list()).proposals.length).toBe(1)
  const v1 = (await list()).proposals[0]!
  expect(v1).toMatchObject({
    kind: 'skill',
    skill: { name: 'JSONL 回归排查', description: '排查离线评测回归时使用' },
    state: 'pending',
    external: false,
  })
  expect((await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).agent.ownSkills ?? []).toEqual([])

  for (const verb of ['save', 'dismiss']) {
    const denied = await owner.request(`custom-agents/${agent.id}/proposals/${v1.id}/${verb}`, {
      method: 'POST',
      body: { requestId: randomUUID(), expectedKind: 'memory' },
    })
    expect(denied.status).toBe(409)
    expect(await denied.json()).toMatchObject({ error: 'agent-proposal-kind' })
  }
  const saveReq = { requestId: randomUUID() }
  const savedV1 = await owner.json<{ skillId: string; agent: CustomAgent }>(`custom-agents/${agent.id}/proposals/${v1.id}/save`, {
    method: 'POST',
    body: saveReq,
  })
  expect(savedV1.skillId).toBeTruthy()
  expect(savedV1.agent.ownSkills).toEqual([
    {
      id: savedV1.skillId,
      name: 'JSONL 回归排查',
      description: '排查离线评测回归时使用',
      content: '1. 对比 baseline\n2. 检查失败样本',
    },
  ])
  // Idempotent retry returns the exact same skillId without duplicating ownSkills.
  const retryV1 = await owner.json<{ skillId: string; agent: CustomAgent }>(`custom-agents/${agent.id}/proposals/${v1.id}/save`, {
    method: 'POST',
    body: saveReq,
  })
  expect(retryV1.skillId).toBe(savedV1.skillId)

  // Proposing v2 with case-insensitive matching name updates the existing skill in-place rather than appending a duplicate.
  await owner.json(`tasks/${sessionId}/prompt`, {
    method: 'POST',
    body: { prompt: 'propose-skill v2-skill', requestId: randomUUID() },
  })
  await settled(owner, sessionId)
  const v2 = (await list()).proposals.find(item => item.id !== v1.id)!
  const savedV2 = await owner.json<{ skillId: string; agent: CustomAgent }>(`custom-agents/${agent.id}/proposals/${v2.id}/save`, {
    method: 'POST',
    body: { requestId: randomUUID() },
  })
  expect(savedV2.skillId).toBe(savedV1.skillId)
  expect(savedV2.agent.ownSkills).toEqual([
    {
      id: savedV1.skillId,
      name: 'JSONL 回归排查',
      description: '排查离线评测与耗时回归时使用',
      content: '1. 对比 baseline\n2. 跑 perf-bench 核对 P95',
    },
  ])
})

test('only an authorized person can rate an actual settled skill use, with one receipt even after the skill is removed', async () => {
  const { host, owner } = await fixture(true)
  const skill = { id: randomUUID(), name: 'JSONL 回归排查', description: '检查离线样本', content: '分别复核超时和失败样本' }
  const agent = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { requestId: randomUUID(), name: '回归助手', harnessId: 'standard', mode: 'agent', model, skills: [], ownSkills: [skill] },
  })
  const base = `custom-agents/${agent.id}`
  const path = base + '/learning'
  const history = async () => (await owner.json<AgentLearning>(path)).histories[0]!
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { customAgentId: agent.id, prompt: 'skill-self-rate', requestId: randomUUID() },
  })
  const ask = (prompt: string) => owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt } })
  const lastTool = async () =>
    (await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.findLast(m => m.role === 'tool' && m.toolName === 'use_personal_skill')
  await settled(owner, sessionId)
  expect(await lastTool()).toMatchObject({ state: 'failed' })
  expect((await history()).uses).toEqual([])

  const prompt = 'skill-apply 检查周三的私有离线样本'
  held = deferred()
  try {
    await ask(prompt)
    await expect.poll(async () => (await history()).uses).toMatchObject([{ sessionId, task: prompt, version: 1, settled: false }])
    const use = (await history()).uses[0]!
    const early = await owner.request(path + '/assess', {
      method: 'POST',
      body: { requestId: randomUUID(), useId: use.id, baseRevision: use.revision, assessment: 'passed' },
    })
    expect(early.status).toBe(409)
    expect(await early.json()).toMatchObject({ error: 'agent-changed' })
  } finally {
    held.resolve()
  }
  await settled(owner, sessionId)
  const use = (await history()).uses[0]!
  expect(use).toMatchObject({ settled: true, revision: 1, task: prompt })
  expect(use.assessment).toBeUndefined()
  const correction = '下次加上基线日期，区分失败与超时。'
  const rating = { requestId: randomUUID(), useId: use.id, baseRevision: use.revision, assessment: 'reworked', correction }
  const sessionPath = path + '?session=' + encodeURIComponent(sessionId)
  const viewer = await host.enroll({ listener: 'unix', scopes: ['view'], dataScope: 'all' })
  const limited = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' })
  expect((await viewer.json<AgentLearning>(path)).histories[0]!.uses).toEqual([use])
  expect((await limited.request(path)).status).toBe(403)
  expect((await limited.request(sessionPath)).status).toBe(403)
  const overview = 'custom-agents/learning-overview'
  expect((await limited.request(overview)).status).toBe(403)
  expect((await owner.request(overview, { method: 'POST', body: {} })).status).toBe(404)
  expect(await viewer.json(path + '?session=other')).toEqual({ uses: [] })
  expect(await owner.json('custom-agents/general/learning?session=' + encodeURIComponent(sessionId))).toEqual({ uses: [] })
  for (const query of ['?session=', '?session=wrong/value', '?session=a&session=b', '?sessionId=typo'])
    expect((await viewer.request(path + query)).status).toBe(400)
  for (const device of [viewer, limited]) {
    expect((await device.request(path + '/assess', { method: 'POST', body: rating })).status).toBe(403)
    const restore = { requestId: randomUUID(), skillId: skill.id, version: 1, baseRevision: agent.revision }
    expect((await device.request(path + '/restore', { method: 'POST', body: restore })).status).toBe(403)
  }
  const wrong = await owner.request('custom-agents/general/learning/assess', { method: 'POST', body: rating })
  expect(wrong.status).toBe(409)
  expect(await wrong.json()).toMatchObject({ error: 'agent-changed' })
  expect((await history()).uses).toEqual([use])

  const assess = path + '/assess'
  for (const invalid of [
    { correction: 'x'.repeat(161) },
    { correction: '   ' },
    { correction: '夹带\n指令' },
    { correction: '反向\u202E显示' },
    { assessment: 'passed' },
    { assessment: 'unrelated' },
    { assessment: null },
  ]) {
    expect((await owner.request(assess, { method: 'POST', body: { ...rating, ...invalid } })).status).toBe(400)
  }
  const refused = await owner.request(assess, { method: 'POST', body: { ...rating, correction: '?token=not-a-real-credential' } })
  expect(refused.status).toBe(422)
  expect(await refused.json()).toMatchObject({ error: 'agent-memory-secret' })
  expect(await owner.json(assess, { method: 'POST', body: rating })).toBe(use.id)
  const expected: SessionSkillUse = {
    id: use.id,
    version: 1,
    runId: use.runId,
    messageId: use.messageId,
    sessionId,
    at: use.at,
    revision: 2,
    assessment: 'reworked',
    hasCorrection: true,
    skillId: skill.id,
    name: skill.name,
  }
  expect(await viewer.json(sessionPath)).toEqual({ uses: [expected] })
  const snapshot = await owner.json<AppSnapshot>('snapshot')
  expect(snapshot.customAgents?.find(item => item.id === agent.id)).toMatchObject({ hasSkillUses: true })
  expect(JSON.stringify(snapshot.customAgents)).not.toContain(correction)
  const response = await viewer.request(overview)
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  // A strict projection excludes prompt, run, source, procedure and correction even on a trusted device.
  expect(await response.json()).toEqual({
    items: [
      {
        owner: agent.id,
        skillId: skill.id,
        name: skill.name,
        version: 1,
        origin: 'manual',
        revision: agent.revision,
        learningRevision: snapshot.customAgents?.find(item => item.id === agent.id)?.learningRevision,
        updatedAt: agent.createdAt,
        usedAt: use.at,
        useId: use.id,
        uses: 1,
        rated: 1,
        passed: 0,
        reworked: 1,
        failed: 0,
        corrections: 1,
      },
    ],
  })
  const stale = await owner.request(assess, { method: 'POST', body: { ...rating, requestId: randomUUID(), correction: '迟到的修订' } })
  expect(stale.status).toBe(409)
  expect(await stale.json()).toMatchObject({ error: 'agent-changed' })
  await ask('skill-history')
  await settled(owner, sessionId)
  const evidence = (await lastTool())!.text
  expect(JSON.parse(evidence)).toMatchObject({
    latestCorrection: { text: correction, evidenceOnly: true, version: 1, sessionId, messageId: use.messageId, assessment: 'reworked' },
    versions: [{ version: 1, rated: 1, reworked: 1, passed: 0 }],
    recent: [{ sessionId, messageId: use.messageId, assessment: 'reworked' }],
  })
  expect(evidence).not.toContain(prompt)
  expect(evidence).not.toContain(skill.content)
  expect((await history()).uses).toEqual([{ ...use, revision: 2, assessment: 'reworked', correction }])
  // A remapped or renamed definition must not rewrite the name the agent used on that turn.
  await owner.json(base, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: agent.revision, ownSkills: [{ ...skill, name: '新版回归检查' }] },
  })
  expect(await owner.json(sessionPath)).toEqual({ uses: [expected] })

  expect(await viewer.json(overview)).toEqual({
    items: [
      {
        owner: agent.id,
        skillId: skill.id,
        name: '新版回归检查',
        changed: ['name'],
        version: 2,
        origin: 'manual',
        revision: agent.revision + 1,
        learningRevision: expect.any(Number),
        updatedAt: expect.any(String),
        uses: 0,
        rated: 0,
        passed: 0,
        reworked: 0,
        failed: 0,
        corrections: 0,
      },
    ],
  })

  // A response lost before the removal can still be recovered. Only the identical request is a replay.
  await owner.json(base, { method: 'PATCH', body: { requestId: randomUUID(), baseRevision: agent.revision + 1, ownSkills: [] } })
  expect(await owner.json(sessionPath)).toEqual({ uses: [] })
  expect(await viewer.json(overview)).toEqual({ items: [] })
  expect((await owner.json<AppSnapshot>('snapshot')).customAgents?.find(item => item.id === agent.id)?.hasSkillUses).toBeUndefined()
  expect(await owner.json(assess, { method: 'POST', body: rating })).toBe(use.id)
  const conflict = await owner.request(assess, { method: 'POST', body: { ...rating, correction: '改写了原因' } })
  expect(conflict.status).toBe(409)
  expect(await conflict.json()).toMatchObject({ error: 'request-conflict' })
  expect((await owner.json<AgentLearning>(path)).histories).toEqual([])
  const audit = await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8')
  const writes = audit
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { action: string; target?: string; detail: { kind: string; before: string; after: string } })
    .filter(row => row.action === 'agent.changed' && row.target === use.id)
  expect(writes.map(row => row.detail.kind)).toEqual(['skill-use', 'skill-assessment'])
  for (const { detail } of writes) expect(detail.before).not.toBe(detail.after)
  expect(audit).toContain('agent.skill.history-read')
  expect(audit).not.toContain(prompt)
  expect(audit).not.toContain(skill.content)
  expect(audit).not.toContain(correction)
}, 30_000)

test.each([false, true])(
  'propose_skill updates the next ACP prompt and live skill tools (restart before delivery: %s)',
  async restart => {
    const root = await mkdtemp(join(tmpdir(), 'latch-skill-sync-'))
    const options = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    let host = await startTestHost(options)
    try {
      let owner = await host.enroll({ listener: 'unix' })
      await owner.confirmedJson('agents', {
        body: {
          id: 'skill-acp',
          name: 'Skill ACP',
          command: process.execPath,
          args: [FAKE_ACP_AGENT],
          env: { FAKE_ACP_MCP: 'dsh', FAKE_ACP_CAPS: 'resume,load', FAKE_ACP_STATE: join(root, 'fake.json') },
        },
      })
      const acpAgent = await owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name: 'ACP 技能搭档', harnessId: 'skill-acp', mode: 'agent', skills: [] },
      })
      const acpChat = await owner.confirmedJson<{ sessionId: string }>('tasks', {
        body: {
          requestId: randomUUID(),
          customAgentId: acpAgent.id,
          prompt: `propose-skill ${JSON.stringify({
            name: '发版门禁自检',
            description: '发版前执行静态检查与构建校验时使用',
            content: '1. 运行 check:quick\n2. 检查 dist 无测试夹具',
            reason: '发版标准流程',
          })}`,
        },
      })
      await settled(owner, acpChat.sessionId)
      await expect
        .poll(async () => (await owner.json<MemoryProposalList>(`custom-agents/${acpAgent.id}/proposals`)).proposals.length)
        .toBe(1)
      const acpProposals = (await owner.json<MemoryProposalList>(`custom-agents/${acpAgent.id}/proposals`)).proposals
      expect(acpProposals[0]).toMatchObject({ kind: 'skill', skill: { name: '发版门禁自检' }, external: false })
      const saved = await owner.json<{ skillId: string }>(`custom-agents/${acpAgent.id}/proposals/${acpProposals[0]!.id}/save`, {
        method: 'POST',
        body: { requestId: randomUUID() },
      })
      if (restart) {
        await host.close()
        host = await startTestHost(options)
        owner = await host.enroll({ listener: 'unix' })
      }
      const ask = async (prompt: string) => {
        await owner.json(`tasks/${acpChat.sessionId}/prompt`, {
          method: 'POST',
          body: { requestId: randomUUID(), prompt },
        })
        await settled(owner, acpChat.sessionId)
        return (await owner.json<TaskDetail>(`tasks/${acpChat.sessionId}`)).messages.findLast(m => m.role === 'assistant')!.text
      }
      const acpReply = await ask('raw')
      expect(acpReply).toContain('发版门禁自检')
      expect(acpReply).toContain('检查 dist 无测试夹具')
      expect(await ask('raw')).not.toContain('检查 dist 无测试夹具')
      const id = `agent/${acpAgent.id}/${saved.skillId}`
      expect(await ask('skills')).toContain(id)
      expect(await ask(`mcp latch-skills read_skill ${JSON.stringify({ id })}`)).toContain('检查 dist 无测试夹具')
      const uses = async () => (await owner.json<AgentLearning>(`custom-agents/${acpAgent.id}/learning`)).histories[0]!.uses
      expect(await uses()).toEqual([])
      const apply = { tool: 'use_personal_skill', args: { action: 'apply', name: '发版门禁自检' } }
      expect(await ask(`browser ${JSON.stringify([apply, apply])}`)).toContain('use_personal_skill: ok')
      const latest = (await owner.json<TaskDetail>(`tasks/${acpChat.sessionId}`)).messages.findLast(message => message.role === 'user')!
      expect(await uses()).toMatchObject([{ version: 1, sessionId: acpChat.sessionId, messageId: latest.id, runId: latest.turnId }])
      await ask(`propose-skill ${JSON.stringify({ name: '核对页面', description: '检查页面时', content: '核对页面标题', fetch: true })}`)
      await expect
        .poll(
          async () =>
            (await owner.json<MemoryProposalList>(`custom-agents/${acpAgent.id}/proposals`)).proposals.find(
              item => item.skill?.name === '核对页面',
            )?.external,
        )
        .toBe(true)
    } finally {
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)
