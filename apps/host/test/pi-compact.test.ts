import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { FAKE_PI_AGENT } from '@latch-code/testkit'
import type { TaskDetail } from '@latch-code/protocol'
import { startTestHost, type TestHost } from './helpers/host.ts'

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0).toReversed()) await host.close()
})

async function piSession() {
  const host = await startTestHost()
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  const sessions = join(host.workspaceRoot, 'pi-sessions')
  await mkdir(sessions)
  await owner.confirmedJson('agents', {
    method: 'POST',
    body: {
      id: 'pi',
      name: 'pi',
      presetId: 'pi',
      command: process.execPath,
      args: [FAKE_PI_AGENT],
      env: { FAKE_PI_SESSIONS: sessions },
    },
  })
  const created = await owner.confirmed('tasks', {
    method: 'POST',
    body: { harnessId: 'pi', prompt: 'say hello', requestId: randomUUID() },
  })
  expect(created.status).toBe(201)
  const { sessionId } = (await created.json()) as { sessionId: string }
  const path = `tasks/${sessionId}`
  const detail = () => owner.json<TaskDetail>(path)
  const prompt = (body: Record<string, unknown>) =>
    owner.request(`${path}/prompt`, { method: 'POST', body: { requestId: randomUUID(), ...body } })
  await expect.poll(async () => (await detail()).summary.status, { timeout: 10_000 }).toBe('idle')
  return { owner, path, detail, prompt }
}

test('reconciles a pi steer retry with the native queue after cancellation', async () => {
  const { owner, path, detail, prompt } = await piSession()
  expect((await prompt({ prompt: 'sleep' })).status).toBe(200)
  await expect.poll(async () => (await detail()).approvals.length, { timeout: 10_000 }).toBe(1)
  const [approval] = (await detail()).approvals
  await owner.json(`approvals/${approval.id}`, { method: 'POST', body: { decision: 'allow', requestId: randomUUID() } })
  await expect.poll(async () => (await detail()).steer, { timeout: 10_000 }).toBe(true)
  const body = { prompt: 'extra step', steer: true, requestId: randomUUID() }
  const rows = async () => (await detail()).messages.filter(message => message.requestId === body.requestId)
  expect(await (await prompt(body)).json()).toMatchObject({ steered: true })
  expect(await rows()).toMatchObject([{ steered: true, steerDelivery: 'pending' }])
  await owner.json(`${path}/cancel`, { method: 'POST', body: { requestId: randomUUID() } })
  await expect.poll(rows, { timeout: 10_000 }).toMatchObject([{ steered: true, steerDelivery: 'not-delivered' }])
  const retry = await prompt(body)
  expect(retry.status).toBe(409)
  expect(await retry.json()).toMatchObject({ error: 'steer-failed' })
  expect(await (await prompt({ ...body, prompt: 'different' })).json()).toMatchObject({ error: 'request-conflict' })
  expect(await rows()).toHaveLength(1)
  expect((await detail()).queue ?? []).toEqual([])
})

test("pi's /compact sent during a turn waits in the queue and runs once the turn ends", async () => {
  const { owner, path, detail, prompt } = await piSession()
  expect((await detail()).commands).toContainEqual(expect.objectContaining({ name: 'compact', idleOnly: true }))

  expect((await prompt({ prompt: 'build it slowly' })).status).toBe(200)
  // pi now starts in ask: this command must be approved before it runs and can exercise compact's busy guard.
  await expect.poll(async () => (await detail()).approvals.length, { timeout: 10_000 }).toBe(1)
  const approval = (await detail()).approvals[0]!
  expect(
    (await owner.request(`approvals/${approval.id}`, { method: 'POST', body: { decision: 'allow', requestId: randomUUID() } })).status,
  ).toBe(200)
  await expect
    .poll(async () => (await detail()).messages.some(message => message.role === 'tool' && message.state === 'running'), {
      timeout: 10_000,
    })
    .toBe(true)
  // Asked to join the turn, it is queued instead: in the turn it would be words to the model.
  const sent = await prompt({ prompt: '/compact keep the plan', steer: true })
  expect(sent.status).toBe(202)
  const [queued] = (await detail()).queue ?? []
  expect(queued?.text).toBe('/compact keep the plan')
  const run = (await detail()).summary.runId
  const joined = await owner.request(`${path}/queue/${queued!.id}/steer`, {
    method: 'POST',
    body: { runId: run, contentRevision: queued!.contentRevision ?? 0 },
  })
  expect(await joined.json()).toMatchObject({ error: 'queue-steer-unavailable' })

  await expect
    .poll(async () => (await detail()).messages.slice(-2).map(message => `${message.role}:${message.text}`), { timeout: 15_000 })
    .toEqual(['user:/compact keep the plan', 'system:pi 已压缩上下文\nSummary of the conversation so far, keeping: keep the plan.'])
  expect((await detail()).queue ?? []).toEqual([])
})
