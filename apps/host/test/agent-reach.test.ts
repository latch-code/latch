import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { AgentReachDecided, AgentReachRequests, AppSnapshot, CustomAgent, CustomAgentDetail, TaskDetail } from '@latch-code/protocol'
import type { ModelProvider, PluginAgentBridge, PluginAgentTriggerInput } from '@latch-code/sdk'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const conversation = 'a'.repeat(64)
const sender = 'c'.repeat(64)
const stranger = 'd'.repeat(64)
const HELD = { sessionId: '', created: false, replayed: false, status: 'held' }

async function setup(prior?: Pick<TestHost, 'dataDir' | 'workspaceRoot'>) {
  /** What the model was handed as a person's turn: a held message never gets here. */
  const prompts: string[] = []
  /** What the connector was asked to say in the conversation. */
  const sent: string[] = []
  let bridge: PluginAgentBridge | undefined
  const clock = { offset: 0 }
  const provider: ModelProvider = {
    id: 'reach-model',
    name: 'Reach fixture',
    model: 'test',
    async *stream({ messages }) {
      const last = messages.at(-1)!
      if (last.role === 'user') prompts.push(last.content)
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
          ctx.registerTool({
            name: 'external_send',
            description: 'Send',
            parameters: { type: 'object' },
            requiresApproval: true,
            async execute() {
              throw new Error('unexpected send')
            },
          })
          bridge!.registerReplyHandler!(
            async ({ text }) => {
              sent.push(text)
              return { status: 'sent', receipt: 'platform-receipt' }
            },
            { outboundTools: ['external_send'] },
          )
        },
      },
    ],
  })
  cleanups.push(() => host.close())
  return { host, bridge: () => bridge!, clock, prompts, sent }
}

type Owner = Awaited<ReturnType<TestHost['enroll']>>

/** An Agent of a device that stands behind unattended runs; `listed`: it takes only the people on its (empty) list. */
async function agentOf(host: TestHost, listed = true) {
  const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
  const created = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { name: 'Triage Bot', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [] },
  })
  const agent = listed
    ? await owner.json<CustomAgent>(`custom-agents/${created.id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: created.revision, reach: { mode: 'listed', people: [] } },
      })
    : created
  return { owner, agent }
}

/** One event from the conversation. Built once per request: sending the same object again is the same request. */
function event(agentId: string, requestId: string, prompt: string, from: string | null = sender, name = '周敏'): PluginAgentTriggerInput {
  return {
    requestId,
    agentId,
    threadKey: `thread-${requestId}`,
    prompt,
    reply: {
      account: 'Fixture bot',
      destination: 'Source chat',
      message: prompt,
      target: { message: requestId },
      receivedAt: new Date().toISOString(),
      conversation: { key: conversation, kind: 'private' },
      chat: { kind: 'private', title: '周敏', body: prompt },
      ...(from ? { sender: { key: from, name } } : {}),
    },
  }
}

const held = (owner: Owner, agentId: string) => owner.json<AgentReachRequests>(`custom-agents/${agentId}/reach`)
const decide = (owner: Owner, agentId: string, id: string, decision: 'once' | 'add' | 'decline', baseRevision?: number) =>
  owner.json<AgentReachDecided>(`custom-agents/${agentId}/reach/${id}`, {
    method: 'POST',
    body: { requestId: randomUUID(), decision, ...(baseRevision === undefined ? {} : { baseRevision }) },
  })
const sessionsOf = async (owner: Owner, agentId: string) =>
  (await owner.json<AppSnapshot>('snapshot')).tasks.filter(task => task.agent?.customAgentId === agentId).map(task => task.id)
const reachOf = async (owner: Owner, agentId: string) => (await owner.json<AppSnapshot>('snapshot')).agentReach?.[agentId]
const idle = (owner: Owner, sessionId: string) =>
  expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, { timeout: 20_000 }).toBe('idle')
const journalOf = async (host: TestHost) =>
  JSON.parse(await readFile(join(host.dataDir, 'agents', 'plugin-triggers.json'), 'utf8')) as { held?: Record<string, unknown> }
const auditOf = async (host: TestHost) =>
  (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { action: string; actor: { listener?: string; deviceId?: string }; detail: Record<string, unknown> })

test('an Agent without a list takes outside messages as before and keeps nothing for its owner', async () => {
  const { host, bridge, prompts } = await setup()
  const { owner, agent } = await agentOf(host, false)
  expect((await owner.json<AppSnapshot>('snapshot')).catalog?.features?.agentReach).toBe(true)
  expect(agent.reach).toBeUndefined()

  const started = await bridge().trigger(event(agent.id, 'open-0001', 'OPEN-1 hello'))
  expect(started).toEqual({ sessionId: expect.any(String), created: true, replayed: false })
  expect(started.status).toBeUndefined()
  await idle(owner, started.sessionId)
  expect(prompts.some(prompt => prompt.includes('OPEN-1'))).toBe(true)
  expect(await sessionsOf(owner, agent.id)).toEqual([started.sessionId])

  expect(await reachOf(owner, agent.id)).toBeUndefined()
  expect(await held(owner, agent.id)).toEqual({ requests: [], dropped: 0 })
  expect((await journalOf(host)).held).toBeUndefined()
  expect((await auditOf(host)).some(row => row.action.startsWith('agent.reach.'))).toBe(false)
}, 30_000)

test('a listed Agent holds a message from someone not on its list: nothing starts and its owner is asked once', async () => {
  const { host, bridge, prompts, sent } = await setup()
  const { owner, agent } = await agentOf(host)
  expect(agent.reach).toEqual({ mode: 'listed', people: [] })

  const first = event(agent.id, 'unlisted-0001', 'UNLISTED-1 please look at this')
  expect(await bridge().trigger(first)).toEqual(HELD)
  expect(await sessionsOf(owner, agent.id)).toEqual([])
  expect(prompts).toEqual([])

  const list = await held(owner, agent.id)
  expect(list.dropped).toBe(0)
  expect(list.requests).toEqual([
    {
      id: expect.stringMatching(/^[a-f0-9]{64}$/u),
      pluginId: 'connector-fixture',
      name: '周敏',
      canAdd: true,
      source: { kind: 'private', title: '周敏' },
      line: 'UNLISTED-1 please look at this',
      heldAt: expect.any(String),
      expiresAt: expect.any(String),
    },
  ])
  expect(await reachOf(owner, agent.id)).toEqual({ held: 1, at: list.requests[0]!.heldAt })

  // The same request again is the same request; other content under its ID is refused.
  expect(await bridge().trigger(first)).toEqual({ ...HELD, replayed: true })
  await expect(bridge().trigger({ ...first, prompt: 'Something else' })).rejects.toMatchObject({ code: 'request-conflict' })
  expect((await held(owner, agent.id)).requests).toHaveLength(1)

  const rows = (await auditOf(host)).filter(row => row.action === 'agent.reach.held')
  expect(rows).toHaveLength(1)
  expect(rows[0]!.actor.listener).toBe('host')
  expect(rows[0]!.detail).toEqual({
    agentId: agent.id,
    pluginId: 'connector-fixture',
    senderHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
  })
  // Who sent it is kept only as the Host's hash; the audit row carries no text.
  expect(rows[0]!.detail.senderHash).not.toBe(sender)
  const files = await Promise.all(
    [join('agents', 'plugin-triggers.json'), join('audit', 'audit.jsonl')].map(path => readFile(join(host.dataDir, path), 'utf8')),
  )
  for (const file of files) expect(file).not.toContain(sender)
  expect(files[1]).not.toContain('UNLISTED-1')

  // A device without the Agent's private data learns nothing of it.
  const limited = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' })
  expect((await limited.json<AppSnapshot>('snapshot')).agentReach).toBeUndefined()
  expect(sent).toEqual([])
}, 30_000)

test('「接这一次」 starts exactly one topic session and adds nobody to the list', async () => {
  const { host, bridge, prompts, sent } = await setup()
  const { owner, agent } = await agentOf(host)
  const first = event(agent.id, 'once-00001', 'ONCE-1 hello')
  expect(await bridge().trigger(first)).toEqual(HELD)
  const [request] = (await held(owner, agent.id)).requests

  const decided = await decide(owner, agent.id, request!.id, 'once')
  expect(decided).toEqual({ decision: 'once', sessionId: expect.any(String) })
  await idle(owner, decided.sessionId!)
  expect(await sessionsOf(owner, agent.id)).toEqual([decided.sessionId])
  expect(prompts.filter(prompt => prompt.includes('ONCE-1'))).toHaveLength(1)
  expect(await held(owner, agent.id)).toEqual({ requests: [], dropped: 0 })
  expect(await reachOf(owner, agent.id)).toBeUndefined()
  expect((await journalOf(host)).held).toBeUndefined()
  expect((await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).agent.reach).toEqual({ mode: 'listed', people: [] })

  // The connector's retry of the accepted event answers with the session it started.
  expect(await bridge().trigger(first)).toEqual({ sessionId: decided.sessionId, created: true, replayed: true })
  // Taking it again changes nothing.
  expect(await decide(owner, agent.id, request!.id, 'once')).toEqual({ decision: 'once', sessionId: decided.sessionId })
  // The next message from the same person is asked about again.
  expect(await bridge().trigger(event(agent.id, 'once-00002', 'ONCE-2 again'))).toEqual(HELD)
  expect(await sessionsOf(owner, agent.id)).toEqual([decided.sessionId])

  const row = (await auditOf(host)).find(item => item.action === 'agent.reach.decided')
  expect(row?.detail).toEqual({
    agentId: agent.id,
    pluginId: 'connector-fixture',
    decision: 'once',
    senderHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
  })
  expect(row?.actor.deviceId).toEqual(expect.any(String))
  expect(sent).toEqual([])
}, 30_000)

test('「接并加入名单」 starts it and lets the same person through afterwards; the form can only take people off', async () => {
  const { host, bridge, prompts } = await setup()
  const { owner, agent } = await agentOf(host)
  expect(await bridge().trigger(event(agent.id, 'add-000001', 'ADD-1 hello'))).toEqual(HELD)
  const [request] = (await held(owner, agent.id)).requests

  // Adding is a change to the Agent: it is checked against the Agent's revision.
  await expect(decide(owner, agent.id, request!.id, 'add')).rejects.toMatchObject({ status: 400 })
  await expect(decide(owner, agent.id, request!.id, 'add', agent.revision + 1)).rejects.toMatchObject({ status: 409 })
  expect(await sessionsOf(owner, agent.id)).toEqual([])

  const decided = await decide(owner, agent.id, request!.id, 'add', agent.revision)
  expect(decided.decision).toBe('add')
  const person = decided.agent!.reach!.people[0]!
  expect(decided.agent!.reach!.people).toEqual([
    { id: expect.stringMatching(/^[a-f0-9]{64}$/u), name: '周敏', from: '周敏', addedAt: expect.any(String) },
  ])
  expect(person.id).not.toBe(sender)
  expect(decided.agent!.revision).toBe(agent.revision + 1)
  await idle(owner, decided.sessionId!)
  expect(await held(owner, agent.id)).toEqual({ requests: [], dropped: 0 })

  // The same person again: no question, a turn starts.
  const second = await bridge().trigger(event(agent.id, 'add-000002', 'ADD-2 again'))
  expect(second.status).toBeUndefined()
  expect(second).toMatchObject({ created: true, replayed: false })
  await idle(owner, second.sessionId)
  expect(prompts.some(prompt => prompt.includes('ADD-2'))).toBe(true)
  // Someone else is still asked about.
  expect(await bridge().trigger(event(agent.id, 'add-000003', 'ADD-3 other', stranger, '陈一'))).toEqual(HELD)
  expect((await sessionsOf(owner, agent.id)).sort()).toEqual([decided.sessionId!, second.sessionId].sort())

  const changes = (await auditOf(host)).filter(row => row.action === 'agent.changed' && row.detail.reach !== undefined)
  expect(changes.map(row => [row.detail.reach, row.detail.reachPeople])).toEqual([
    ['listed', 0],
    ['listed', 1],
  ])

  // A form cannot put anyone on the list, only take people off.
  const patch = (people: string[], baseRevision: number) =>
    owner.json<CustomAgent>(`custom-agents/${agent.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision, reach: { mode: 'listed', people } },
    })
  await expect(patch([person.id, 'e'.repeat(64)], decided.agent!.revision)).rejects.toMatchObject({
    status: 400,
    body: { error: 'agent-reach-person' },
  })
  const emptied = await patch([], decided.agent!.revision)
  expect(emptied.reach).toEqual({ mode: 'listed', people: [] })
  expect(await bridge().trigger(event(agent.id, 'add-000004', 'ADD-4 removed'))).toEqual(HELD)

  // Back to everyone: the list is gone, and what was held stays for the owner to decide.
  const open = await owner.json<CustomAgent>(`custom-agents/${agent.id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: emptied.revision, reach: null },
  })
  expect(open.reach).toBeUndefined()
  const third = await bridge().trigger(event(agent.id, 'add-000005', 'ADD-5 open', stranger, '陈一'))
  expect(third.status).toBeUndefined()
  expect(third.created).toBe(true)
  expect((await held(owner, agent.id)).requests).toHaveLength(2)
}, 60_000)

test('「不接」 drops the request: nothing starts, nothing is said, and a retry asks nobody again', async () => {
  const { host, bridge, prompts, sent } = await setup()
  const { owner, agent } = await agentOf(host)
  const first = event(agent.id, 'decline-0001', 'DECLINE-1 hello')
  expect(await bridge().trigger(first)).toEqual(HELD)
  const [request] = (await held(owner, agent.id)).requests

  expect(await decide(owner, agent.id, request!.id, 'decline')).toEqual({ decision: 'decline' })
  expect(await held(owner, agent.id)).toEqual({ requests: [], dropped: 0 })
  expect(await reachOf(owner, agent.id)).toBeUndefined()
  expect(await sessionsOf(owner, agent.id)).toEqual([])
  expect((await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).agent.reach).toEqual({ mode: 'listed', people: [] })

  // The connector's retry is answered as held and is not put to the owner again.
  expect(await bridge().trigger(first)).toEqual({ ...HELD, replayed: true })
  expect(await held(owner, agent.id)).toEqual({ requests: [], dropped: 0 })
  expect(await decide(owner, agent.id, request!.id, 'decline')).toEqual({ decision: 'decline' })
  await expect(decide(owner, agent.id, request!.id, 'once')).rejects.toMatchObject({ status: 404, body: { error: 'agent-reach-gone' } })
  // No block list: the next message from the same person is asked about as the first was.
  expect(await bridge().trigger(event(agent.id, 'decline-0002', 'DECLINE-2 again'))).toEqual(HELD)
  expect((await held(owner, agent.id)).requests).toHaveLength(1)

  expect((await auditOf(host)).filter(row => row.action === 'agent.reach.decided').map(row => row.detail.decision)).toEqual(['decline'])
  expect(prompts).toEqual([])
  expect(sent).toEqual([])
}, 30_000)

test('an event without a verified sender is held and can be taken once, never added', async () => {
  const { host, bridge, prompts } = await setup()
  const { owner, agent } = await agentOf(host)
  // One with a reply source that names nobody, one with no source at all.
  expect(await bridge().trigger(event(agent.id, 'nobody-0001', 'NOBODY-1 hello', null))).toEqual(HELD)
  expect(await bridge().trigger({ requestId: 'nobody-0002', agentId: agent.id, prompt: 'NOBODY-2 plain event' })).toEqual(HELD)

  const list = await held(owner, agent.id)
  expect(list.requests.map(request => [request.canAdd, request.name, request.line])).toEqual([
    [false, undefined, 'NOBODY-1 hello'],
    [false, undefined, 'NOBODY-2 plain event'],
  ])
  expect(list.requests[1]!.source).toBeUndefined()
  expect((await auditOf(host)).filter(row => row.action === 'agent.reach.held').map(row => row.detail)).toEqual([
    { agentId: agent.id, pluginId: 'connector-fixture' },
    { agentId: agent.id, pluginId: 'connector-fixture' },
  ])

  await expect(decide(owner, agent.id, list.requests[0]!.id, 'add', agent.revision)).rejects.toMatchObject({
    status: 400,
    body: { error: 'agent-reach-no-sender' },
  })
  expect(await sessionsOf(owner, agent.id)).toEqual([])
  expect((await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).agent.reach).toEqual({ mode: 'listed', people: [] })

  const decided = await decide(owner, agent.id, list.requests[1]!.id, 'once')
  await idle(owner, decided.sessionId!)
  expect(prompts.some(prompt => prompt.includes('NOBODY-2'))).toBe(true)
  expect(prompts.some(prompt => prompt.includes('NOBODY-1'))).toBe(false)
  expect((await held(owner, agent.id)).requests.map(request => request.line)).toEqual(['NOBODY-1 hello'])
}, 30_000)

test('held requests are bounded: five from one sender and twenty for one Agent, the rest counted and not kept', async () => {
  const { host, bridge, clock, prompts } = await setup()
  const { owner, agent } = await agentOf(host)
  const from = (n: number) => n.toString(16).padStart(2, '0').repeat(32)
  let taken = 0
  /** A plugin may trigger twelve times a minute; a kept request uses one of them. */
  const hold = async (requestId: string, key: string) => {
    if (taken > 0 && taken % 10 === 0) clock.offset += 61_000
    taken += 1
    expect(await bridge().trigger(event(agent.id, requestId, `BOUND ${requestId}`, key, 'Sender'))).toEqual(HELD)
  }

  for (let n = 1; n <= 5; n++) await hold(`bound-same-${n}`, sender)
  const sixth = event(agent.id, 'bound-same-6', 'BOUND one too many from one sender')
  await expect(bridge().trigger(sixth)).rejects.toMatchObject({ status: 429, code: 'agent-reach-full' })
  // Not kept means not kept: the same event again is counted once.
  await expect(bridge().trigger(sixth)).rejects.toMatchObject({ code: 'agent-reach-full' })

  for (let n = 1; n <= 15; n++) await hold(`bound-other-${n}`, from(n))
  await expect(bridge().trigger(event(agent.id, 'bound-other-16', 'BOUND one too many', from(16), 'Sender'))).rejects.toMatchObject({
    code: 'agent-reach-full',
  })

  const list = await held(owner, agent.id)
  expect(list.requests).toHaveLength(20)
  expect(list.dropped).toBe(2)
  expect(await reachOf(owner, agent.id)).toMatchObject({ held: 20, dropped: 2 })
  expect((await auditOf(host)).filter(row => row.action === 'agent.reach.held')).toHaveLength(20)
  expect(await sessionsOf(owner, agent.id)).toEqual([])
  expect(prompts).toEqual([])

  // Declining one makes room for one more.
  await decide(owner, agent.id, list.requests[0]!.id, 'decline')
  await hold('bound-other-17', from(17))
  expect((await held(owner, agent.id)).requests).toHaveLength(20)
}, 120_000)

test('a held request is dropped silently when its reply could no longer be decided, without a timer', async () => {
  const { host, bridge, clock, prompts, sent } = await setup()
  const { owner, agent } = await agentOf(host)
  const first = event(agent.id, 'expire-0001', 'EXPIRE-1 hello')
  expect(await bridge().trigger(first)).toEqual(HELD)
  const [request] = (await held(owner, agent.id)).requests
  // A standard Agent's reply can be decided for eight hours: sooner than the day a request is kept at most.
  const kept = Date.parse(request!.expiresAt) - Date.parse(request!.heldAt)
  expect(kept).toBeGreaterThanOrEqual(8 * 3_600_000)
  expect(kept).toBeLessThan(8 * 3_600_000 + 5_000)

  clock.offset = 8 * 3_600_000 + 60_000
  expect(await reachOf(owner, agent.id)).toBeUndefined()
  expect(await held(owner, agent.id)).toEqual({ requests: [], dropped: 0 })
  await expect(decide(owner, agent.id, request!.id, 'once')).rejects.toMatchObject({ status: 404, body: { error: 'agent-reach-gone' } })
  // Reading the list is what clears the file.
  await expect.poll(async () => (await journalOf(host)).held).toBeUndefined()
  expect(await sessionsOf(owner, agent.id)).toEqual([])
  expect(prompts).toEqual([])
  expect(sent).toEqual([])

  // Past its time the ID is free again: the event is a new request.
  expect(await bridge().trigger(first)).toEqual(HELD)
  expect((await held(owner, agent.id)).requests).toHaveLength(1)
}, 30_000)

test('held requests survive a Host restart and can still be taken', async () => {
  const first = await setup()
  const { owner, agent } = await agentOf(first.host)
  expect(await first.bridge().trigger(event(agent.id, 'restart-0001', 'RESTART-1 with a source'))).toEqual(HELD)
  expect(await first.bridge().trigger({ requestId: 'restart-0002', agentId: agent.id, prompt: 'RESTART-2 plain event' })).toEqual(HELD)
  const before = await held(owner, agent.id)
  expect(before.requests).toHaveLength(2)
  await first.host.host.close()

  const restarted = await setup(first.host)
  const reader = await restarted.host.enroll({ listener: 'unix', dataScope: 'all' })
  expect(await reachOf(reader, agent.id)).toMatchObject({ held: 2 })
  const after = await held(reader, agent.id)
  expect(after.requests.map(request => [request.id, request.line])).toEqual(before.requests.map(request => [request.id, request.line]))
  expect(restarted.prompts).toEqual([])

  const plain = after.requests.find(request => request.line.startsWith('RESTART-2'))!
  const decided = await decide(reader, agent.id, plain.id, 'once')
  await idle(reader, decided.sessionId!)
  expect(restarted.prompts.filter(prompt => prompt.includes('RESTART-2'))).toHaveLength(1)
  expect((await held(reader, agent.id)).requests.map(request => request.line)).toEqual(['RESTART-1 with a source'])
}, 60_000)

test('reading held requests needs the Agent’s private data, and deciding one needs the scope that runs it', async () => {
  const { host, bridge, prompts } = await setup()
  const { owner, agent } = await agentOf(host)
  expect(await bridge().trigger(event(agent.id, 'scope-0001', 'SCOPE-1 hello'))).toEqual(HELD)
  const [request] = (await held(owner, agent.id)).requests

  const viewer = await host.enroll({ listener: 'unix', scopes: ['view'], dataScope: 'all' })
  expect((await held(viewer, agent.id)).requests).toHaveLength(1)
  for (const decision of ['once', 'add', 'decline'] as const)
    await expect(decide(viewer, agent.id, request!.id, decision, agent.revision)).rejects.toMatchObject({ status: 403 })

  const work = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' })
  await expect(held(work, agent.id)).rejects.toMatchObject({ status: 403 })
  for (const decision of ['once', 'add', 'decline'] as const)
    await expect(decide(work, agent.id, request!.id, decision, agent.revision)).rejects.toMatchObject({ status: 403 })

  // A request is decided on its own Agent only.
  const other = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { name: 'Other Bot', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [] },
  })
  await expect(decide(owner, other.id, request!.id, 'once')).rejects.toMatchObject({ status: 404 })
  await expect(held(owner, 'agt_00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ status: 404 })

  expect((await held(owner, agent.id)).requests).toHaveLength(1)
  expect(await sessionsOf(owner, agent.id)).toEqual([])
  expect(prompts).toEqual([])
  expect((await auditOf(host)).some(row => row.action === 'agent.reach.decided')).toBe(false)
}, 30_000)
