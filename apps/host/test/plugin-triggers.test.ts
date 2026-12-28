import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FAKE_ACP_AGENT, seedLegacyAgents } from '@latch-code/testkit'
import { afterEach, expect, test, vi } from 'vitest'
import type { AppSnapshot, CustomAgent, PluginReplySummary, PluginReplyView, TaskDetail } from '@latch-code/protocol'
import type { ModelMessage, ModelProvider, PluginAgentBridge } from '@latch-code/sdk'
import { PluginTriggers } from '../src/plugin-triggers.ts'
import { PluginReplies } from '../src/plugin-replies.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function setup(
  withReplies = false,
  prior?: Pick<TestHost, 'dataDir' | 'workspaceRoot'>,
  beforePlatformWrite?: () => Promise<void>,
  pluginId = 'connector-fixture',
  seed?: ReturnType<typeof seedLegacyAgents>,
) {
  const sent: Array<{ operationId: string; target: Readonly<Record<string, string>>; text: string }> = []
  const offered: string[][] = []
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
    async *stream({ messages, tools }) {
      offered.push(tools.map(tool => tool.name))
      const last = messages.at(-1)!
      if (last.role === 'user' && last.content.includes('FAIL_TOPIC')) throw new Error('Fixture failure')
      if (last.role === 'user' && last.content.includes('HOLD') && gate.held) await gate.held
      if (last.role === 'user' && last.content.includes('WRITE')) {
        yield {
          type: 'tool-call',
          call: { id: `call-write-${randomUUID()}`, name: 'write_file', arguments: { path: 'event.md', content: 'event\n' } },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield {
        type: 'text',
        text: last.content.includes('DRAFT')
          ? ['```latch-reply', 'For the original sender', '```'].join('\n')
          : 'Acknowledged external event.',
      }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    ...(prior ? { dataDir: prior.dataDir, workspaceRoot: prior.workspaceRoot } : {}),
    ...(seed ? { seed } : {}),
    now: () => Date.now() + clock.offset,
    providerId: provider.id,
    plugins: [
      {
        id: pluginId,
        name: 'Connector fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider(provider)
          bridge = ctx.agents
          if (withReplies) {
            ctx.registerTool({
              name: 'external_send',
              description: 'Send',
              parameters: { type: 'object' },
              requiresApproval: true,
              async execute() {
                throw new Error('unexpected send')
              },
            })
            ctx.registerTool({
              name: 'external_read',
              description: 'Read',
              parameters: { type: 'object' },
              requiresApproval: true,
              async execute() {
                return { text: 'Read' }
              },
            })
            bridge!.registerReplyHandler!(
              async ({ target, text, operationId, authorize }) => {
                await beforePlatformWrite?.()
                try {
                  authorize()
                } catch {
                  return { status: 'unavailable' }
                }
                sent.push({ target, text, operationId })
                return { status: 'sent', receipt: 'platform-receipt' }
              },
              { outboundTools: ['external_send'] },
            )
          }
        },
      },
    ],
  })
  cleanups.push(() => host.close())
  return { host, bridge: () => bridge!, clock, hold, sent, offered, release: () => gate.release?.() }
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
  const metaPath = join(host.dataDir, 'sessions-meta.json')
  const meta = JSON.parse(await readFile(metaPath, 'utf8'))
  delete meta.sessions.find((row: { id: string }) => row.id === sessionId).pluginContext
  await writeFile(metaPath, JSON.stringify(meta), { mode: 0o600 })
  const restarted = await setup(false, host)
  const reader = await restarted.host.enroll({ listener: 'unix', dataScope: 'all' })
  expect((await reader.json<AppSnapshot>('snapshot')).pluginTopics).toEqual([{ sessionId, receivedAt: updated![0]!.receivedAt }])
  const next = await restarted
    .bridge()
    .trigger({ requestId: 'inbound_upgraded', agentId: agent.id, threadKey: 'topic-a', prompt: 'Fresh external context' })
  expect(next.created).toBe(true)
  expect(next.sessionId).not.toBe(sessionId)
  expect((await reader.json<AppSnapshot>('snapshot')).pluginTopics?.map(row => row.sessionId).sort()).toEqual(
    [sessionId, next.sessionId].sort(),
  )
  await reader.json(`tasks/${sessionId}`, { method: 'PATCH', body: { archived: true } })
  expect((await reader.json<AppSnapshot>('snapshot')).pluginTopics?.map(row => row.sessionId)).toEqual([next.sessionId])
}, 30_000)

test('the next plugin event after a Harness switch opens a new topic and keeps prior receipts', async () => {
  const { host, bridge } = await setup()
  const { owner, agent } = await agentOf(host)
  const harnessId = 'incoming-acp'
  await owner.confirmedJson('agents', {
    body: { id: harnessId, name: 'Fake ACP', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} },
  })
  const inbound = (requestId: string) => bridge().trigger({ agentId: agent.id, threadKey: 'topic', requestId, prompt: requestId })
  const first = await inbound('original-event')
  await expect.poll(() => statusOf(owner, first.sessionId)).toBe('idle')
  await owner.json(`custom-agents/${agent.id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: agent.revision, harnessId, switchHarness: true },
  })
  const next = await inbound('new-event')
  expect(next.created).toBe(true)
  expect(next.sessionId).not.toBe(first.sessionId)
  await expect.poll(() => statusOf(owner, next.sessionId), { timeout: 12_000 }).toBe('idle')
  const detail = await owner.json<TaskDetail>(`tasks/${next.sessionId}`)
  expect(detail.summary.harnessId).toBe(harnessId)
  expect(detail.messages.filter(m => m.role === 'user')).toHaveLength(1)
  expect((await inbound('original-event')).sessionId).toBe(first.sessionId)
  expect((await inbound('next-event')).sessionId).toBe(next.sessionId)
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

test('successive plugin inputs keep their own context, and a person can resume privately without sharing that history', async () => {
  const fact = 'Synthetic global preference: use a violet cover'
  const seen: ModelMessage[][] = []
  let connector: PluginAgentBridge | undefined
  let resume: (() => void) | undefined
  const waiting = new Promise<void>(resolve => {
    resume = resolve
  })
  const host = await startTestHost({
    seed: seedLegacyAgents({ general: { instructions: 'Fixture owner', skills: [] } }),
    providerId: 'context-fixture',
    plugins: [
      {
        id: 'context-fixture',
        name: 'Context fixture',
        version: '1',
        description: '',
        activate(ctx) {
          connector = ctx.agents
          ctx.registerProvider({
            id: 'context-fixture',
            name: 'Context fixture',
            model: 'test',
            async *stream({ messages }) {
              seen.push(structuredClone(messages))
              if (seen.length === 1) await waiting
              yield { type: 'text', text: messages.some(message => message.content.includes(fact)) ? fact : 'Public fixture response' }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      },
    ],
  })
  cleanups.push(() => host.close())
  const { owner, agent } = await agentOf(host)
  await owner.json('custom-agents/general/memories', { method: 'POST', body: { requestId: randomUUID(), content: fact } })
  const trigger = (requestId: string) =>
    connector!.trigger({ agentId: agent.id, threadKey: 'original-topic', requestId, prompt: 'External fixture question' })
  const first = await trigger('context_first')
  await expect.poll(() => seen.length).toBe(1)
  const queued = trigger('context_queued')
  resume!()
  const second = await queued
  expect(second).toMatchObject({ sessionId: first.sessionId, created: false })
  await expect.poll(() => statusOf(owner, second.sessionId)).toBe('idle')
  await owner.json(`tasks/${first.sessionId}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: 'My private follow-up' } })
  await expect.poll(() => statusOf(owner, first.sessionId)).toBe('idle')
  const next = await trigger('context_next')
  expect(next.created).toBe(true)
  expect(next.sessionId).not.toBe(first.sessionId)
  await expect.poll(() => statusOf(owner, next.sessionId)).toBe('idle')
  expect(seen.map(turn => turn.some(message => message.content.includes(fact)))).toEqual([false, false, true, false])
  expect(seen[3]!.some(message => message.content.includes('My private follow-up'))).toBe(false)
  expect((await owner.json<TaskDetail>(`tasks/${first.sessionId}`)).messages.some(message => message.text.includes(fact))).toBe(true)
}, 30_000)

test('an inbound bound just before a private follow-up moves once into a fresh topic', async () => {
  const { host, bridge, sent } = await setup(true)
  const { owner, agent } = await agentOf(host)
  const trigger = (requestId: string) =>
    bridge().trigger({
      requestId,
      agentId: agent.id,
      threadKey: 'context-race',
      prompt: 'DRAFT',
      reply: {
        account: 'Fixture bot',
        destination: 'Fixture chat',
        message: 'Draft requested',
        target: { original: requestId },
      },
    })
  const first = await trigger('before_person')
  await expect.poll(() => statusOf(owner, first.sessionId)).toBe('idle')
  const bind = PluginReplies.prototype.bind
  const raced = vi.spyOn(PluginReplies.prototype, 'bind').mockImplementationOnce(async function (this: PluginReplies, ...args) {
    const value = await bind.apply(this, args)
    expect(value.continueId).toBe(first.sessionId)
    await owner.json(`tasks/${first.sessionId}/prompt`, {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'Private fixture note' },
    })
    await expect.poll(() => statusOf(owner, first.sessionId)).toBe('idle')
    return value
  })
  try {
    const moved = await trigger('racing_person')
    expect(moved.created).toBe(true)
    expect(moved.sessionId).not.toBe(first.sessionId)
    await expect.poll(() => statusOf(owner, moved.sessionId)).toBe('idle')
    const rows = async (id: string) => (await owner.json<{ replies: PluginReplyView[] }>(`tasks/${id}/source-replies`)).replies
    await expect.poll(async () => (await rows(moved.sessionId)).map(row => row.status)).toEqual(['draft'])
    expect(await rows(first.sessionId)).toHaveLength(1)
    expect(await trigger('racing_person')).toMatchObject({ sessionId: moved.sessionId, replayed: true })
    expect(sent).toEqual([])
  } finally {
    raced.mockRestore()
  }
}, 30_000)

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

test('deleted owners leave the active inbox without erasing private history, trigger receipts or draft decisions', async () => {
  const seed = seedLegacyAgents({ general: { instructions: 'Shared notes', skills: [] } })
  const { host, bridge } = await setup(true, undefined, undefined, 'lark', seed)
  const { owner, agent } = await agentOf(host)
  const inbound = (agentId: string, requestId: string, prompt: string) => ({
    agentId,
    requestId,
    prompt,
    threadKey: requestId,
    reply: { account: 'bot', destination: 'private chat', message: prompt, target: { message: requestId } },
  })
  const draft = inbound(agent.id, 'deleted_draft', 'DRAFT')
  const { sessionId } = await bridge().trigger(draft)
  const failed = await bridge().trigger({ agentId: agent.id, requestId: 'deleted_failed', prompt: 'FAIL_TOPIC' })
  const kept = await bridge().trigger(inbound('general', 'kept_topic', 'Keep this topic'))
  await expect.poll(() => statusOf(owner, failed.sessionId)).toBe('failed')
  await expect.poll(() => statusOf(owner, kept.sessionId)).toBe('idle')
  const snapshot = () => owner.json<AppSnapshot>('snapshot')
  await expect.poll(async () => (await snapshot()).sourceReplyAttention?.[0]?.sessionId).toBe(sessionId)
  const before = await snapshot()
  expect(before.pluginTopics?.map(topic => topic.sessionId).sort()).toEqual([sessionId, kept.sessionId, failed.sessionId].sort())
  const failure = before.tasks.find(task => task.id === failed.sessionId)!
  expect(failure.board).toMatchObject({ group: 'attention', reason: 'failed' })
  const inbox = async () => (await owner.json<{ conversations: { sessionId: string }[] }>('lark-conversations')).conversations
  expect((await inbox()).map(row => row.sessionId).sort()).toEqual([sessionId, kept.sessionId].sort())

  await owner.json(`custom-agents/${agent.id}`, { method: 'DELETE', body: { requestId: randomUUID() } })
  const after = await snapshot()
  expect(after.pluginTopics?.map(topic => topic.sessionId)).toEqual([kept.sessionId])
  expect((await inbox()).map(row => row.sessionId)).toEqual([kept.sessionId])
  expect(after.tasks.find(task => task.id === failed.sessionId)).toMatchObject({
    status: 'failed',
    board: { group: 'done', settle: failure.board!.settle },
  })
  expect(after.sourceReplyAttention).toEqual(before.sourceReplyAttention)
  expect((await owner.json<TaskDetail>(`tasks/${failed.sessionId}`)).summary.board).toEqual({
    group: 'done',
    settle: failure.board!.settle,
  })

  await owner.json('custom-agents/general', { method: 'DELETE', body: { requestId: randomUUID() } })
  expect((await snapshot()).pluginTopics).toBeUndefined()
  expect(await inbox()).toEqual([])
  await host.host.close()
  const restored = await setup(true, host, undefined, 'lark')
  const reader = await restored.host.enroll({ listener: 'unix', dataScope: 'all' })
  const current = await reader.json<AppSnapshot>('snapshot')
  expect(current.pluginTopics).toBeUndefined()
  expect(current.sourceReplyAttention).toEqual(before.sourceReplyAttention)
  expect(await reader.json('lark-conversations')).toEqual({ conversations: [] })
  const history = await reader.json<TaskDetail>(`tasks/${sessionId}`)
  expect(history.messages.some(message => message.text.includes('DRAFT'))).toBe(true)
  expect(await reader.json(`tasks/${sessionId}/source-replies`)).toMatchObject({ replies: [{ status: 'draft' }] })
  expect(await restored.bridge().trigger(draft)).toMatchObject({ sessionId, replayed: true })
  expect(restored.sent).toEqual([])
}, 30_000)

test('a later receive-only input hides the previous sent Lark reply on the same topic', async () => {
  const { host, bridge, sent } = await setup(true, undefined, undefined, 'lark')
  const { owner, agent } = await agentOf(host)
  const base = { agentId: agent.id, threadKey: 'same-lark-topic' }
  const first = {
    ...base,
    requestId: 'lark_initial',
    prompt: 'DRAFT',
    reply: { account: 'bot', destination: 'private chat', message: 'Hello', target: { message: 'first' } },
  }
  const accepted = await bridge().trigger(first)
  const path = `tasks/${accepted.sessionId}/source-replies`
  const replies = async () => (await owner.json<{ replies: PluginReplyView[] }>(path)).replies
  await expect.poll(async () => (await replies())[0]?.status).toBe('draft')
  const [row] = await replies()
  await owner.json(path + '/' + row!.id + '/decision', {
    method: 'POST',
    body: { requestId: randomUUID(), baseRevision: row!.revision, decision: 'allow' },
  })
  const previews = async () => (await owner.json<{ conversations: unknown[] }>('lark-conversations')).conversations
  expect(await previews()).toEqual([
    expect.objectContaining({ sessionId: accepted.sessionId, status: 'sent', outgoing: true, preview: row!.text }),
  ])
  const version = (await owner.json<AppSnapshot>('snapshot')).sourceReplyRevision
  const next = await bridge().trigger({ ...base, requestId: 'lark_receive_only', prompt: 'Read only' })
  expect((await owner.json<AppSnapshot>('snapshot')).sourceReplyRevision).not.toBe(version)
  expect(next).toMatchObject({ sessionId: accepted.sessionId, created: false })
  expect(await previews()).toEqual([])
  await bridge().trigger(first)
  expect(await previews()).toEqual([])
  expect(sent).toHaveLength(1)
  expect((await replies())[0]?.status).toBe('sent')
  const fresh = await bridge().trigger({
    ...first,
    requestId: 'lark_back_to_replies',
    prompt: 'Different message',
    reply: { ...first.reply, message: 'New inbound', target: { message: 'third' } },
  })
  expect(fresh.sessionId).toBe(accepted.sessionId)
  expect(await previews()).toEqual([expect.objectContaining({ preview: 'New inbound', outgoing: false })])
  await expect.poll(() => statusOf(owner, fresh.sessionId)).toBe('idle')
  await host.host.close()
  // Older installations kept the receipt's payload and timestamp, but did not copy the payload into the thread mapping.
  const journalPath = join(host.dataDir, 'agents', 'plugin-triggers.json')
  const journal = JSON.parse(await readFile(journalPath, 'utf8'))
  for (const thread of Object.values(journal.threads) as Array<{ latestHash?: string }>) delete thread.latestHash
  await writeFile(journalPath, JSON.stringify(journal), { mode: 0o600 })
  const restored = await setup(true, host, undefined, 'lark')
  const reader = await restored.host.enroll({ listener: 'unix', dataScope: 'all' })
  expect(await reader.json('lark-conversations')).toEqual({
    conversations: [expect.objectContaining({ preview: 'New inbound', outgoing: false })],
  })
}, 30_000)

test('two incoming messages keep separate private drafts and only the approved text goes to its pinned target', async () => {
  const { host, bridge, sent, offered } = await setup(true)
  const { owner, agent } = await agentOf(host)
  const trigger = (id: string, prompt: string) =>
    bridge().trigger({
      requestId: id,
      agentId: agent.id,
      threadKey: 'private-thread',
      prompt,
      reply: { account: 'Fixture Bot', destination: 'Test room', message: prompt, target: { message: id, account: 'fixture-account' } },
    })
  const first = await trigger('message_001', 'DRAFT')
  const path = `tasks/${first.sessionId}/source-replies`
  const read = async () => (await owner.json<{ replies: PluginReplyView[] }>(path)).replies
  await expect.poll(async () => (await read())[0]?.status).toBe('draft')
  const [a] = await read()
  expect(a?.text).toBe('For the original sender')
  expect(a).not.toHaveProperty('target')
  const index = await owner.json<{ replies: PluginReplySummary[] }>(path + '?summary=1')
  expect(index.replies).toEqual([
    {
      id: a!.id,
      sessionId: first.sessionId,
      turnRequestId: a!.turnRequestId,
      destination: a!.destination,
      status: a!.status,
      revision: a!.revision,
      expiresAt: a!.expiresAt,
    },
  ])
  expect((await owner.json<{ reply: PluginReplyView }>(path + '/' + a!.id)).reply).toEqual(a)
  expect((await owner.request(path + '/' + randomUUID())).status).toBe(404)
  expect(offered.at(-1)).toContain('external_read')
  expect(offered.at(-1)).not.toContain('external_send')

  const second = await trigger('message_002', 'Private working note')
  expect(second.sessionId).toBe(first.sessionId)
  await expect.poll(() => statusOf(owner, first.sessionId)).toBe('idle')
  expect(offered.at(-1)).not.toContain('external_send')
  const rows = await read()
  const b = rows.find(row => row.id !== a!.id)!
  expect(b.status).toBe('available')
  const limited = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' })
  expect((await limited.request(path)).status).toBe(403)
  expect((await limited.request(path + '?summary=1')).status).toBe(403)
  expect((await limited.request(path + '/' + a!.id)).status).toBe(403)
  const draftPath = `${path}/${a!.id}/draft`
  const decisionPath = `${path}/${a!.id}/decision`
  const text = 'Edited by the owner'
  const edited = await owner.json<{ reply: PluginReplyView }>(draftPath, {
    method: 'POST',
    body: { requestId: randomUUID(), baseRevision: a!.revision, text },
  })
  const body = { decision: 'allow', requestId: randomUUID(), baseRevision: edited.reply.revision }
  const reader = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'all' })
  expect((await reader.request(decisionPath, { method: 'POST', body })).status).toBe(403)
  expect(sent).toHaveLength(0)
  const approved = await owner.json<{ reply: PluginReplyView }>(decisionPath, { method: 'POST', body })
  expect(approved.reply).toMatchObject({ status: 'sent', receipt: 'platform-receipt' })
  await owner.json(decisionPath, { method: 'POST', body })
  expect(sent).toEqual([{ text, operationId: expect.any(String), target: { message: 'message_001', account: 'fixture-account' } }])
  expect(await trigger('message_001', 'DRAFT')).toMatchObject({ replayed: true, sessionId: first.sessionId })
  await owner.json(`${path}/${b.id}/decision`, {
    method: 'POST',
    body: { decision: 'reject', requestId: randomUUID(), baseRevision: b.revision },
  })
  expect(sent).toHaveLength(1)
}, 30_000)

test('a local grant covers future replies in one conversation and can be withdrawn while a turn is running', async () => {
  const { host, bridge, hold, release, sent } = await setup(true)
  const { owner, agent } = await agentOf(host)
  expect(bridge().conversationReplies).toBe(true)
  expect(bridge().conversationReplyTiming).toBe(true)
  const trigger = (requestId: string, key = 'a', prompt = 'DRAFT', receivedAt = new Date().toISOString()) =>
    bridge().trigger({
      requestId,
      agentId: agent.id,
      threadKey: 'same-thread',
      prompt,
      reply: {
        account: 'Fixture bot',
        destination: 'Source chat',
        message: prompt,
        target: { message: requestId },
        receivedAt,
        conversation: { key: key.repeat(64), kind: 'private' },
      },
    })
  const { sessionId } = await trigger('policy-message-1')
  const path = 'tasks/' + sessionId + '/source-replies'
  const latest = async () => (await owner.json<{ replies: PluginReplyView[] }>(path)).replies[0]!
  await expect.poll(async () => (await latest()).status).toBe('draft')
  const first = await latest()
  expect(first.policy).toEqual({ mode: 'review', revision: 0, audience: 'private' })
  const rule = path + '/' + first.id + '/policy'
  const via = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'admin', 'approve:elevated', 'run'], dataScope: 'all' })
  const enable = { method: 'POST', body: { requestId: randomUUID(), mode: 'direct', baseRevision: 0 } }
  expect((await via.request(rule, enable)).status).toBe(403)
  const configured = await owner.confirmedJson<{ reply: PluginReplyView }>(rule, enable)
  expect(configured.reply).toMatchObject({ status: 'draft', policy: { mode: 'direct', revision: 1 } })
  expect((await owner.request(rule, enable)).status).toBe(200)
  expect(sent).toHaveLength(0)
  const outsider = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run', 'approve:elevated'], dataScope: 'all' })
  const lower = { method: 'POST', body: { requestId: randomUUID(), mode: 'review', baseRevision: 1 } }
  expect((await outsider.request(rule, lower)).status).toBe(403)

  await trigger('buffered-before-permission', 'a', 'DRAFT', '2020-01-01T00:00:00.000Z')
  await expect.poll(async () => (await latest()).status).toBe('draft')
  expect(sent).toHaveLength(0)
  await trigger('policy-message-2')
  await expect.poll(async () => (await latest()).status).toBe('sent')
  await trigger('policy-message-2')
  expect(sent.map(item => item.target.message)).toEqual(['policy-message-2'])
  await trigger('policy-message-3', 'b')
  await expect.poll(async () => (await latest()).status).toBe('draft')
  expect((await latest()).policy?.mode).toBe('review')
  await trigger('policy-private-note', 'a', 'Internal reasoning only')
  await expect.poll(() => statusOf(owner, sessionId)).toBe('idle')
  expect((await latest()).status).toBe('available')

  hold()
  await trigger('policy-message-4', 'a', 'HOLD DRAFT')
  await expect.poll(() => statusOf(owner, sessionId)).toBe('running')
  expect((await via.json<{ reply: PluginReplyView }>(rule, lower)).reply.policy?.mode).toBe('review')
  expect((await via.request(rule, lower)).status).toBe(200)
  // Re-enabling does not promote an event received under the revoked grant.
  await owner.confirmedJson(rule, { method: 'POST', body: { requestId: randomUUID(), mode: 'direct', baseRevision: 2 } })
  release()
  await expect.poll(async () => (await latest()).status).toBe('draft')
  expect(sent.map(item => item.target.message)).toEqual(['policy-message-2'])
  const stale = { method: 'POST', body: { ...lower.body, requestId: randomUUID() } }
  expect((await via.request(rule, stale)).status).toBe(409)
}, 30_000)

test('revoking a conversation grant or its granting device during platform lookup prevents the automatic send', async () => {
  let reached!: () => void
  let resume!: () => void
  let arrived: Promise<void>
  let wait: Promise<void>
  const pause = () => {
    arrived = new Promise<void>(resolve => {
      reached = resolve
    })
    wait = new Promise<void>(resolve => {
      resume = resolve
    })
  }
  const { host, bridge, sent } = await setup(true, undefined, () => {
    reached()
    return wait
  })
  const { owner, agent } = await agentOf(host)
  const admin = await host.enroll({ listener: 'unix', dataScope: 'all' })
  const trigger = (requestId: string) =>
    bridge().trigger({
      requestId,
      agentId: agent.id,
      threadKey: 'mentioned-room',
      prompt: 'DRAFT',
      reply: {
        account: 'Fixture bot',
        destination: 'Group',
        message: requestId,
        target: { original: requestId },
        receivedAt: new Date().toISOString(),
        conversation: { key: 'c'.repeat(64), kind: 'group-mention' },
      },
    })
  const { sessionId } = await trigger('grant-first-message')
  const root = 'tasks/' + sessionId + '/source-replies'
  const latest = async () => (await admin.json<{ replies: PluginReplyView[] }>(root)).replies[0]!
  await expect.poll(async () => (await latest()).status).toBe('draft')
  const path = root + '/' + (await latest()).id + '/policy'
  const change = (mode: string, baseRevision: number) => ({ method: 'POST', body: { requestId: randomUUID(), mode, baseRevision } })
  await owner.confirmedJson(path, change('direct', 0))
  pause()
  await trigger('grant-second-message')
  await arrived!
  try {
    await admin.json(path, change('review', 1))
  } finally {
    resume()
  }
  await expect.poll(async () => (await latest()).status).toBe('draft')
  expect(sent).toHaveLength(0)
  await owner.confirmedJson(path, change('direct', 2))
  pause()
  await trigger('grant-third-message')
  await arrived!
  try {
    const scopes = owner.device.scopes
    await admin.json(`devices/${owner.id}`, { method: 'PATCH', body: { scopes: scopes.filter(scope => scope !== 'approve:elevated') } })
    await admin.confirmedJson(`devices/${owner.id}`, { method: 'PATCH', body: { scopes } })
  } finally {
    resume()
  }
  await expect.poll(async () => (await latest()).status).toBe('draft')
  expect((await latest()).policy?.mode).toBe('review')
  expect(sent).toHaveLength(0)
  await owner.confirmedJson(path, change('direct', 3))
  pause()
  await trigger('grant-fourth-message')
  await arrived!
  try {
    await admin.json(`devices/${owner.id}`, { method: 'DELETE' })
  } finally {
    resume()
  }
  await expect.poll(async () => (await latest()).status).toBe('draft')
  expect(sent).toHaveLength(0)
}, 30_000)

test('an external ACP agent can propose a source reply without any messaging MCP tools', async () => {
  const { host, bridge, sent } = await setup(true)
  const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
  const repliesFile = join(host.root, 'acp-replies.json')
  const log = join(host.root, 'wire-events.log')
  await writeFile(
    repliesFile,
    JSON.stringify(['```latch-reply\nReviewed external reply\n```', 'Public follow-up', 'Local fixture', 'New public topic']),
  )
  await owner.confirmedJson('agents', {
    body: {
      id: 'inbound-acp',
      name: 'Fixture ACP',
      command: process.execPath,
      args: [FAKE_ACP_AGENT],
      env: { FAKE_ACP_REPLY_QUEUE: repliesFile, FAKE_ACP_LOG: log },
    },
  })
  const agent = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { requestId: randomUUID(), name: 'External fixture', harnessId: 'inbound-acp', mode: 'agent', skills: [] },
  })
  const { sessionId } = await bridge().trigger({
    requestId: 'external_acp_1',
    threadKey: 'external-acp-topic',
    agentId: agent.id,
    prompt: 'Hi',
    reply: {
      account: 'Bot A',
      destination: 'Private chat',
      message: 'Hi',
      target: { message: 'inbound-a', account: 'account-a' },
    },
  })
  const path = `tasks/${sessionId}/source-replies`
  await expect.poll(async () => (await owner.json<{ replies: PluginReplyView[] }>(path)).replies[0]?.text).toBe('Reviewed external reply')
  const {
    replies: [draft],
  } = await owner.json<{ replies: PluginReplyView[] }>(path)
  expect(sent).toHaveLength(0)
  const { reply } = await owner.json<{ reply: PluginReplyView }>(`${path}/${draft!.id}/decision`, {
    method: 'POST',
    body: { decision: 'allow', requestId: randomUUID(), baseRevision: draft!.revision },
  })
  expect(reply.status).toBe('sent')
  expect(sent).toEqual([
    { text: 'Reviewed external reply', target: { message: 'inbound-a', account: 'account-a' }, operationId: expect.any(String) },
  ])
  const followUp = (requestId: string) =>
    bridge().trigger({ requestId, agentId: agent.id, threadKey: 'external-acp-topic', prompt: 'Public ACP question' })
  expect((await followUp('next_acp_public')).sessionId).toBe(sessionId)
  await expect.poll(() => statusOf(owner, sessionId)).toBe('idle')
  await owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: 'Private ACP follow-up' } })
  await expect.poll(() => statusOf(owner, sessionId)).toBe('idle')
  const next = await followUp('new_acp_public')
  expect(next.sessionId).not.toBe(sessionId)
  await expect.poll(() => statusOf(owner, next.sessionId)).toBe('idle')
  const prompts = (await readFile(log, 'utf8'))
    .trim()
    .split('\n')
    .map(
      line =>
        JSON.parse(line) as {
          event: string
          method?: string
          pid: number
          params?: { sessionId: string }
        },
    )
    .filter(event => event.event === 'recv' && event.method === 'session/prompt')
  expect(prompts).toHaveLength(4)
  const identity = prompts.map(event => [event.pid, event.params?.sessionId])
  expect(identity[1]).toEqual(identity[0])
  expect(identity[2]).toEqual(identity[0])
  expect(identity[3]).not.toEqual(identity[0])
  expect(JSON.stringify(prompts[3])).not.toContain('Private ACP follow-up')
}, 30_000)

test('recovers the exact accepted original and continued inputs when their source bindings lost their attach write', async () => {
  const original = await setup(true)
  const { owner, agent } = await agentOf(original.host)
  const trigger = async (requestId: string, prompt: string) => {
    const result = await original.bridge().trigger({
      requestId,
      agentId: agent.id,
      threadKey: 'recover',
      prompt,
      reply: { account: 'Bot', destination: 'Source', message: prompt, target: { id: requestId } },
    })
    await expect.poll(() => statusOf(owner, result.sessionId)).toBe('idle')
    return result.sessionId
  }
  const id = await trigger('incoming_first', 'first private acknowledgement')
  expect(await trigger('incoming_second', 'second DRAFT')).toBe(id)
  await original.host.host.close()
  const file = join(original.host.dataDir, 'agents', 'plugin-replies.json')
  const journal = JSON.parse(await readFile(file, 'utf8'))
  expect(journal.rows).toHaveLength(2)
  for (const row of journal.rows) {
    delete row.sessionId
    delete row.text
    row.revision = 1
    row.requests = {}
    row.status = 'available'
  }
  await writeFile(file, JSON.stringify(journal), { mode: 0o600 })
  const restarted = await setup(true, original.host)
  const reader = await restarted.host.enroll({ listener: 'unix', dataScope: 'all' })
  // Post-start reply draft reconciliation runs asynchronously after Host startup.
  await expect
    .poll(async () =>
      (await reader.json<{ replies: PluginReplyView[] }>(`tasks/${id}/source-replies`)).replies.map(reply => [reply.message, reply.status]),
    )
    .toEqual([
      ['second DRAFT', 'draft'],
      ['first private acknowledgement', 'available'],
    ])
  expect(restarted.sent).toEqual([])
}, 30_000)

test.each(['missing', 'newer'])(
  'continues the next new event after a crash with a %s thread mapping',
  async mapping => {
    const firstHost = await setup(true)
    const { owner, agent } = await agentOf(firstHost.host)
    const input = (id: string) => ({
      agentId: agent.id,
      prompt: id,
      requestId: id,
      threadKey: 'backlog',
      reply: { account: 'Fixture', destination: 'Topic', message: id, target: { id } },
    })
    const file = (name: string) => join(firstHost.host.dataDir, 'agents', `plugin-${name}.json`)
    const read = async (name: string) => JSON.parse(await readFile(file(name), 'utf8'))
    // Capture the actual durable binding produced by the Host before its attach write.
    const attach = PluginReplies.prototype.attach
    let beforeAttach = ''
    const snapshot = vi.spyOn(PluginReplies.prototype, 'attach').mockImplementationOnce(async function (
      this: PluginReplies,
      requestId,
      sessionId,
    ) {
      beforeAttach = await readFile(file('replies'), 'utf8')
      return attach.call(this, requestId, sessionId)
    })
    const first = await firstHost
      .bridge()
      .trigger(input('received_A'))
      .finally(() => snapshot.mockRestore())
    await expect.poll(() => statusOf(owner, first.sessionId)).toBe('idle')
    let nextSessionId = first.sessionId
    if (mapping === 'newer') {
      await owner.json(`tasks/${first.sessionId}`, { method: 'PATCH', body: { archived: true } })
      const newer = await firstHost.bridge().trigger(input('received_newer'))
      expect(newer.sessionId).not.toBe(first.sessionId)
      nextSessionId = newer.sessionId
      await expect.poll(() => statusOf(owner, nextSessionId)).toBe('idle')
    }
    await firstHost.host.host.close()
    const replies = await read('replies')
    const pending = JSON.parse(beforeAttach).rows[0]
    expect(pending.sessionId).toBeUndefined()
    expect(pending.triggerReceipt).toMatchObject({ key: expect.any(String), thread: expect.any(String) })
    replies.rows[0] = pending
    const triggers = await read('triggers')
    delete triggers.receipts[pending.triggerReceipt.key]
    if (mapping === 'missing') delete triggers.threads[pending.triggerReceipt.thread]
    triggers.sessions = triggers.sessions.filter((id: string) => id !== first.sessionId)
    await Promise.all([
      writeFile(file('replies'), JSON.stringify(replies), { mode: 0o600 }),
      writeFile(file('triggers'), JSON.stringify(triggers), { mode: 0o600 }),
    ])
    const restarted = await setup(true, firstHost.host)
    expect((await read('replies')).rows[0].triggerReceipt).toBeUndefined()
    const recovered = await read('triggers')
    expect(recovered.receipts[pending.triggerReceipt.key]).toMatchObject({
      hash: pending.triggerHash,
      created: true,
      sessionId: first.sessionId,
    })
    expect(recovered.threads[pending.triggerReceipt.thread].sessionId).toBe(nextSessionId)
    expect(recovered.sessions).toContain(first.sessionId)
    // B arrives without a replay of A. Only B should ever enter the model on the new Host.
    expect(await restarted.bridge().trigger(input('received_B'))).toEqual({ created: false, replayed: false, sessionId: nextSessionId })
    expect(await restarted.bridge().trigger(input('received_A'))).toEqual({ created: true, replayed: true, sessionId: first.sessionId })
    await expect.poll(() => restarted.offered.length).toBe(1)
    expect(restarted.sent).toEqual([])
  },
  30_000,
)

test('rechecks unattended authority before handing a continued event to its driver', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'plugin-trigger-authority-'))
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }))
  const agentId = 'agt_00000000-0000-4000-8000-000000000001'
  let allowed = true
  let accepted = 0
  const triggers = await PluginTriggers.open({
    dataDir,
    ownerKey: () => 'owner',
    targets: () => [],
    audit: { append: async () => ({ seq: 1, hash: '0'.repeat(64) }) },
    authorize: () => {
      if (!allowed) throw new Error('unattended level reduced')
      return { deviceId: 'owner-device' }
    },
    threadState: async () => 'idle',
    startSession: async ({ authorize }) => {
      authorize()
      accepted++
      return { sessionId: 'bound' }
    },
    continueSession: async ({ authorize }) => {
      allowed = false
      authorize()
      accepted++
    },
    changed: () => {},
  })
  cleanups.push(() => triggers.close())
  const bridge = triggers.bridgeFor('receiver')
  await bridge.trigger({ agentId, threadKey: 'chat', requestId: 'incoming-start', prompt: 'Start' })
  await expect(bridge.trigger({ agentId, threadKey: 'chat', requestId: 'incoming-followup', prompt: 'Follow-up' })).rejects.toThrow(
    'unattended level reduced',
  )
  expect(accepted).toBe(1)
})
