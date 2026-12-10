import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { AppSnapshot, CustomAgent, TaskDetail } from '@latch-code/protocol'
import type { ModelProvider, PluginAgentBridge } from '@latch-code/sdk'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function setup(prior?: Pick<TestHost, 'dataDir' | 'workspaceRoot'>) {
  let bridge: PluginAgentBridge | undefined
  const clock = { offset: 0 }
  const gate: { release?: () => void; held?: Promise<void> } = {}
  const hold = () => {
    gate.held = new Promise<void>(resolve => (gate.release = resolve))
  }
  const provider: ModelProvider = {
    id: 'trigger-model',
    name: 'Trigger fixture',
    model: 'test',
    async *stream({ messages }) {
      const last = messages.at(-1)!
      if (last.role === 'user' && last.content.includes('HOLD') && gate.held) await gate.held
      if (last.role === 'user' && last.content.includes('WRITE')) {
        yield {
          type: 'tool-call',
          call: { id: `call-write-${randomUUID()}`, name: 'write_file', arguments: { path: 'event.md', content: 'event\n' } },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text', text: 'Acknowledged external event.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    ...(prior ? { dataDir: prior.dataDir, workspaceRoot: prior.workspaceRoot } : {}),
    now: () => Date.now() + clock.offset,
    providerId: provider.id,
    plugins: [
      {
        id: 'connector-fixture',
        name: 'Connector fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider(provider)
          bridge = ctx.agents
        },
      },
    ],
  })
  cleanups.push(() => host.close())
  return { host, bridge: () => bridge!, clock, hold, release: () => gate.release?.() }
}

async function agentOf(host: TestHost) {
  const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
  const agent = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { name: 'Triage Bot', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [] },
  })
  return { owner, agent }
}

const statusOf = async (owner: Awaited<ReturnType<typeof agentOf>>['owner'], sessionId: string) =>
  (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status

test('a refused trigger does not use up the plugin’s allowance', async () => {
  const { host, bridge } = await setup()
  // No device stands behind an unattended run yet: every trigger is refused before it counts.
  const agentId = 'agt_00000000-0000-4000-8000-000000000000'
  for (let n = 0; n < 12; n++)
    await expect(bridge().trigger({ requestId: `evt_refused_${n}`, agentId, prompt: 'Refused' })).rejects.toMatchObject({
      code: 'plugin-trigger-owner',
    })
  const { agent } = await agentOf(host)
  const started = await bridge().trigger({ requestId: 'evt_allowed_0', agentId: agent.id, prompt: 'Allowed' })
  expect(started.created).toBe(true)
}, 30_000)

test('lists receive-only topics privately by latest accepted inbound, including older journals', async () => {
  const { host, bridge, clock } = await setup()
  const { owner, agent } = await agentOf(host)
  const trigger = (requestId: string) => bridge().trigger({ requestId, agentId: agent.id, threadKey: 'topic-a', prompt: 'Private inbound' })
  const { sessionId } = await trigger('inbound_first')
  await expect.poll(() => statusOf(owner, sessionId)).toBe('idle')
  const topics = async () => (await owner.json<AppSnapshot>('snapshot')).pluginTopics
  const first = await topics()
  expect(first).toEqual([{ sessionId, receivedAt: expect.any(String) }])
  clock.offset += 60_000
  expect((await trigger('inbound_second')).sessionId).toBe(sessionId)
  const updated = await topics()
  expect(updated).toHaveLength(1)
  expect(updated![0]!.receivedAt > first![0]!.receivedAt).toBe(true)
  await trigger('inbound_first')
  expect(await topics()).toEqual(updated)
  const limited = await host.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'work' })
  expect((await limited.json<AppSnapshot>('snapshot')).pluginTopics).toBeUndefined()
  expect((await owner.json<AppSnapshot>('snapshot?part=attention')).pluginTopics).toBeUndefined()

  await expect.poll(() => statusOf(owner, sessionId)).toBe('idle')
  await host.host.close()
  const path = join(host.dataDir, 'agents', 'plugin-triggers.json')
  const journal = JSON.parse(await readFile(path, 'utf8'))
  // Older journals can keep only the thread mapping after the individual receipts expire.
  journal.receipts = {}
  delete journal.sessions
  await writeFile(path, JSON.stringify(journal), { mode: 0o600 })
  const restarted = await setup(host)
  const reader = await restarted.host.enroll({ listener: 'unix', dataScope: 'all' })
  expect((await reader.json<AppSnapshot>('snapshot')).pluginTopics).toEqual([{ sessionId, receivedAt: updated![0]!.receivedAt }])
  await reader.json(`tasks/${sessionId}`, { method: 'PATCH', body: { archived: true } })
  expect((await reader.json<AppSnapshot>('snapshot')).pluginTopics).toBeUndefined()
}, 30_000)

test('an approval a triggered session raises expires as a schedule’s does', async () => {
  const { host, bridge, clock } = await setup()
  const { owner, agent } = await agentOf(host)
  const first = await bridge().trigger({ requestId: 'evt_write_0001', agentId: agent.id, threadKey: 'thread-1', prompt: 'WRITE it' })
  await expect.poll(() => statusOf(owner, first.sessionId), { timeout: 20_000 }).toBe('waiting-approval')
  clock.offset = 8 * 3_600_000 + 60_000
  await expect.poll(() => statusOf(owner, first.sessionId), { timeout: 20_000 }).toBe('cancelled')

  // A follow-up on the thread is watched the same way.
  clock.offset += 60_000
  const again = await bridge().trigger({ requestId: 'evt_write_0002', agentId: agent.id, threadKey: 'thread-1', prompt: 'WRITE again' })
  expect(again).toMatchObject({ sessionId: first.sessionId, created: false })
  await expect.poll(() => statusOf(owner, first.sessionId), { timeout: 20_000 }).toBe('waiting-approval')
  clock.offset += 8 * 3_600_000 + 60_000
  await expect.poll(() => statusOf(owner, first.sessionId), { timeout: 20_000 }).toBe('cancelled')
}, 60_000)

test('a trigger on a busy thread waits behind the running turn in the same session, and a full wait is refused', async () => {
  const { host, bridge, hold, release } = await setup()
  const { owner, agent } = await agentOf(host)
  hold()
  const first = await bridge().trigger({ requestId: 'evt_busy_0000', agentId: agent.id, threadKey: 'thread-busy', prompt: 'HOLD here' })
  await expect.poll(() => statusOf(owner, first.sessionId), { timeout: 20_000 }).toBe('running')

  const waiting = [1, 2, 3, 4, 5].map(n =>
    bridge().trigger({ requestId: `evt_busy_000${n}`, agentId: agent.id, threadKey: 'thread-busy', prompt: `Follow-up ${n}` }),
  )
  await expect(
    bridge().trigger({ requestId: 'evt_busy_0006', agentId: agent.id, threadKey: 'thread-busy', prompt: 'One too many' }),
  ).rejects.toMatchObject({ code: 'plugin-trigger-queue-full' })
  release()
  const results = await Promise.all(waiting)
  for (const result of results) expect(result).toEqual({ sessionId: first.sessionId, created: false, replayed: false })
  await expect.poll(() => statusOf(owner, first.sessionId), { timeout: 20_000 }).toBe('idle')
  const detail = await owner.json<TaskDetail>(`tasks/${first.sessionId}`)
  expect(detail.messages.filter(message => message.role === 'user').map(message => message.text.split('\n').at(-1))).toEqual([
    'HOLD here',
    'Follow-up 1',
    'Follow-up 2',
    'Follow-up 3',
    'Follow-up 4',
    'Follow-up 5',
  ])
}, 60_000)

test('a trigger waits at most 30 minutes behind a turn that does not end', async () => {
  const { host, bridge, clock, hold, release } = await setup()
  const { owner, agent } = await agentOf(host)
  hold()
  const first = await bridge().trigger({ requestId: 'evt_long_0000', agentId: agent.id, threadKey: 'thread-long', prompt: 'HOLD here' })
  await expect.poll(() => statusOf(owner, first.sessionId), { timeout: 20_000 }).toBe('running')
  const waiting = bridge().trigger({ requestId: 'evt_long_0001', agentId: agent.id, threadKey: 'thread-long', prompt: 'Follow-up' })
  const outcome = waiting.then(
    () => 'sent',
    (error: { code?: string }) => error.code,
  )
  await new Promise(resolve => setTimeout(resolve, 500))
  clock.offset = 31 * 60_000
  expect(await outcome).toBe('plugin-trigger-busy')
  release()
  await expect.poll(() => statusOf(owner, first.sessionId), { timeout: 20_000 }).toBe('idle')
  expect((await owner.json<TaskDetail>(`tasks/${first.sessionId}`)).messages.filter(message => message.role === 'user')).toHaveLength(1)
}, 60_000)
