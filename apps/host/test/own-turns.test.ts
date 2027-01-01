import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { CustomAgent, TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { startTestHost, type TestHost } from './helpers/host.ts'

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close()
})
const SLOW = { timeout: 15_000 }

/** A Host with a fake ACP v2 agent, the protocol that says when an agent works without having been asked. */
async function setup() {
  const host = await startTestHost()
  hosts.push(host)
  const log = join(host.workspaceRoot, 'agent.log')
  const owner = await host.enroll({ listener: 'unix' })
  await owner.confirmedJson('agents', {
    method: 'POST',
    body: { id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_V2: '1', FAKE_ACP_LOG: log } },
  })
  const start = async (body: Record<string, unknown>) => {
    const created = await owner.confirmedJson<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), ...body },
    })
    const detail = () => owner.json<TaskDetail>(`tasks/${created.sessionId}`)
    const prompt = (input: Record<string, unknown>) =>
      owner.request(`tasks/${created.sessionId}/prompt`, { method: 'POST', body: { requestId: randomUUID(), ...input } })
    return { sessionId: created.sessionId, detail, prompt }
  }
  const audited = async (action: string) =>
    (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { action: string; target?: string; detail?: Record<string, unknown> })
      .filter(row => row.action === action)
  const cancels = async () =>
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { event: string; method?: string })
      .filter(row => row.event === 'recv' && row.method === 'session/cancel').length
  return { host, owner, start, audited, cancels }
}
const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`
const texts = (detail: TaskDetail) => detail.messages.map(message => message.ownTurn?.cause ?? message.text)

test('a turn the Harness begins after a person’s message is recorded, and a message queued in it follows it', async () => {
  const { start, audited } = await setup()
  const session = await start({
    harnessId: 'fake',
    workspaceId: 'default',
    prompt: steps({ later: [{ say: 'the build is green' }, { wait: 400 }], after: 50 }, { say: 'waiting for the build' }),
  })
  await expect.poll(async () => (await session.detail()).messages.some(message => message.ownTurn), SLOW).toBe(true)
  const own = await session.detail()
  const opener = own.messages.findLast(message => message.ownTurn)!
  expect(own.summary).toMatchObject({ status: 'running', runId: opener.turnId })
  expect(opener).toMatchObject({ role: 'system', ownTurn: { cause: 'other', after: expect.any(String) } })
  expect(await audited('task.turn.self-started')).toMatchObject([
    { target: session.sessionId, detail: { sessionId: session.sessionId, runId: opener.turnId, cause: 'other' } },
  ])

  expect((await session.prompt({ prompt: 'echo next', queue: true })).status).toBe(202)
  await expect.poll(async () => texts(await session.detail()).at(-1), SLOW).toBe('echo: echo next')
  expect(texts(await session.detail()).slice(1)).toEqual([
    'waiting for the build',
    'other',
    'the build is green',
    'echo next',
    'echo: echo next',
  ])
})

test('in an Agent’s chat the turn is stopped and leaves nothing', async () => {
  const { owner, start, audited, cancels } = await setup()
  const agent = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { requestId: randomUUID(), name: 'Helper', harnessId: 'fake', mode: 'agent' },
  })
  const chat = await start({
    customAgentId: agent.id,
    prompt: steps({ later: [{ say: 'nobody asked for this' }, { wait: 5000 }], after: 50 }, { say: 'done' }),
  })
  await expect.poll(cancels, SLOW).toBe(1)
  await expect.poll(async () => (await chat.detail()).summary.status, SLOW).toBe('idle')
  const detail = await chat.detail()
  expect(texts(detail).slice(1)).toEqual(['done'])
  expect(await audited('task.turn.self-started')).toEqual([])
  // The next message goes out once the refused turn has ended, and is answered by a turn of its own.
  expect((await chat.prompt({ prompt: 'echo next' })).status).toBe(200)
  await expect.poll(async () => texts(await chat.detail()).at(-1), SLOW).toBe('echo: echo next')
  expect(await cancels()).toBe(1)
})
