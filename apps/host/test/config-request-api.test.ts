import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { AppError } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import type { AppSnapshot, TaskDetail } from '@latch-code/protocol'
import { startTestHost, type TestHost } from './helpers/host.ts'

const hosts: TestHost[] = []
const gates: Array<() => void> = []
afterEach(async () => {
  for (const release of gates.splice(0)) release()
  vi.restoreAllMocks()
  for (const host of hosts.splice(0).toReversed()) await host.close()
})
async function fixture(extraEnv: Record<string, string> = {}) {
  const host = await startTestHost()
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' }),
    other = await host.enroll({ listener: 'unix' }),
    log = join(host.workspaceRoot, 'acp-config-log')
  await owner.confirmedJson('agents', {
    method: 'POST',
    body: {
      id: 'config-fixture',
      name: 'Config fixture',
      command: process.execPath,
      args: [FAKE_ACP_AGENT],
      presetId: 'codex',
      env: {
        FAKE_ACP_CONFIG: 'options',
        FAKE_ACP_MODES: 'read-only,workspace-write,danger-full-access',
        FAKE_ACP_INITIAL_MODE: 'read-only',
        FAKE_ACP_LOG: log,
        ...extraEnv,
      },
    },
  })
  const created = await owner.confirmed('tasks', {
    method: 'POST',
    body: { harnessId: 'config-fixture', prompt: 'echo ready', requestId: randomUUID() },
  })
  expect(created.status).toBe(201)
  const { sessionId } = (await created.json()) as { sessionId: string },
    path = `tasks/${sessionId}`
  await expect.poll(async () => (await owner.json<TaskDetail>(path)).summary.status).toBe('idle')
  const calls = async () =>
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { event: string; method?: string })
      .filter(entry => entry.event === 'recv' && entry.method === 'session/set_config_option').length
  const detail = () => owner.json<TaskDetail>(path)
  return { host, owner, other, path, sessionId, calls, detail }
}
const input = () => ({ requestId: randomUUID(), configId: 'model', value: 'large' })

test('real ACP changes are fenced, concurrent requests merge, another device sees no receipt, and GET is read-only', async () => {
  const f = await fixture(),
    request = input(),
    real = f.host.host.bridge.setConfig.bind(f.host.host.bridge)
  expect((await f.owner.json<AppSnapshot>('snapshot')).catalog?.features?.configReceipts).toBe(true)
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  gates.push(release)
  const setter = vi.spyOn(f.host.host.bridge, 'setConfig').mockImplementationOnce(async (...args) => {
    await gate
    await real(...args)
  })
  const first = f.owner.request(`${f.path}/config`, { method: 'POST', body: request })
  await expect.poll(() => setter.mock.calls.length).toBe(1)
  const duplicate = f.owner.request(`${f.path}/config`, { method: 'POST', body: request })
  expect(await f.owner.json(`${f.path}/config-requests/${request.requestId}`)).toEqual({ state: 'pending' })
  expect(await f.other.json(`${f.path}/config-requests/${request.requestId}`)).toEqual({ state: 'unknown' })
  expect((await f.owner.request(`${f.path}/config`, { method: 'POST', body: { ...request, value: 'small' } })).status).toBe(409)
  release()
  expect((await first).status).toBe(200)
  expect((await duplicate).status).toBe(200)
  expect(setter).toHaveBeenCalledTimes(1)
  expect(await f.calls()).toBe(1)
  expect(await f.owner.json(`${f.path}/config-requests/${request.requestId}`)).toEqual({ state: 'applied' })
  expect(await f.owner.json(`${f.path}/config`, { method: 'POST', body: request })).toEqual({ accepted: true })
  expect(await f.calls()).toBe(1)
  expect((await f.detail()).config?.find(row => row.id === 'model')?.currentValue).toBe('large')
  const disk = await readFile(join(f.host.dataDir, 'sessions-meta.json'), 'utf8')
  expect(disk).not.toContain('"large"')
  expect(disk).not.toContain('"configId"')
})

test('a real applied ACP change with a lost acknowledgement stays unknown and never replays the process request', async () => {
  const f = await fixture(),
    request = input(),
    real = f.host.host.bridge.setConfig.bind(f.host.host.bridge)
  vi.spyOn(f.host.host.bridge, 'setConfig').mockImplementationOnce(async (...args) => {
    await real(...args)
    throw new AppError(504, 'agent-timeout', 'fixture acknowledgement missing')
  })
  expect((await f.owner.request(`${f.path}/config`, { method: 'POST', body: request })).status).toBe(503)
  expect(await f.owner.json(`${f.path}/config-requests/${request.requestId}`)).toEqual({ state: 'unknown' })
  expect((await f.detail()).config?.find(row => row.id === 'model')?.currentValue).toBe('large')
  expect((await f.owner.request(`${f.path}/config`, { method: 'POST', body: request })).status).toBe(503)
  expect(await f.calls()).toBe(1)
})

test('distinguishes invalid local values from unknown dispatch and keeps legacy requests compatible', async () => {
  const f = await fixture(),
    request = { ...input(), value: 'unlisted' }
  expect((await f.owner.request(`${f.path}/config`, { method: 'POST', body: request })).status).toBe(400)
  expect(await f.owner.json(`${f.path}/config-requests/${request.requestId}`)).toEqual({ state: 'failed' })
  expect((await f.owner.request(`${f.path}/config`, { method: 'POST', body: request })).status).toBe(409)
  expect(await f.calls()).toBe(0)
  expect(await f.owner.json(`${f.path}/config`, { method: 'POST', body: { configId: 'model', value: 'large' } })).toEqual({
    accepted: true,
  })
  expect(await f.calls()).toBe(1)
})

test('accepts a saved custom model with a receipt only on the model setting and replays it once', async () => {
  const f = await fixture()
  const value = 'vendor/custom'
  await f.owner.json('agents/config-fixture/models', { method: 'PUT', body: { models: [value] } })
  const write = (body: ReturnType<typeof input>) => f.owner.request(`${f.path}/config`, { method: 'POST', body })
  expect((await write({ ...input(), value, configId: 'mode' })).status).toBe(400)
  expect(await f.calls()).toBe(0)
  const request = { ...input(), value }
  expect((await write(request)).status).toBe(200)
  expect((await f.detail()).config?.find(row => row.id === 'model')?.currentValue).toBe(value)
  expect(await f.owner.json(`${f.path}/config-requests/${request.requestId}`)).toEqual({ state: 'applied' })
  expect((await write(request)).status).toBe(200)
  expect(await f.calls()).toBe(1)
})

test('widens a mode at once, and the receipt replays it without another change', async () => {
  const f = await fixture(),
    request = { requestId: randomUUID(), configId: 'mode', value: 'workspace-write' }
  const confirmations = f.host.presence.requests.length
  expect((await f.owner.request(`${f.path}/config`, { method: 'POST', body: request })).status).toBe(200)
  expect(await f.owner.json(`${f.path}/config-requests/${request.requestId}`)).toEqual({ state: 'applied' })
  expect((await f.owner.request(`${f.path}/config`, { method: 'POST', body: request })).status).toBe(200)
  expect((await f.owner.request(`${f.path}/config`, { method: 'POST', body: { ...request, value: 'danger-full-access' } })).status).toBe(
    409,
  )
  expect(f.host.presence.requests).toHaveLength(confirmations)
  expect(await f.calls()).toBe(1)
})

test('rechecks revocation after the durable fence before forwarding to the actual ACP process, and records that change as failed', async () => {
  const f = await fixture(),
    request = input(),
    real = f.host.host.bridge.setConfig.bind(f.host.host.bridge)
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  gates.push(release)
  const setter = vi.spyOn(f.host.host.bridge, 'setConfig').mockImplementationOnce(async (...args) => {
    await gate
    await real(...args)
  })
  const pending = f.owner.request(`${f.path}/config`, { method: 'POST', body: request })
  await expect.poll(() => setter.mock.calls.length).toBe(1)
  await f.other.json(`devices/${f.owner.id}`, { method: 'PATCH', body: { scopes: ['view'] } })
  release()
  // Refused before anything reached the agent: certainly not applied, so failed rather than unknown.
  expect((await pending).status).toBe(403)
  expect(await f.calls()).toBe(0)
  expect(await f.owner.json(`${f.path}/config-requests/${request.requestId}`)).toEqual({ state: 'failed' })
  expect((await f.owner.request(`${f.path}/config`, { method: 'POST', body: request })).status).toBe(403)
})

test('a change refused while a turn is starting is a failed change, not an unknown one', async () => {
  const f = await fixture(),
    request = input()
  // What the ACP runtime answers when a prompt reached the session first and its turn has not gone out yet.
  vi.spyOn(f.host.host.bridge, 'setConfig').mockRejectedValueOnce(new AppError(409, 'task-running', '会话正在启动，请稍后再修改设置'))
  const refused = await f.owner.request(`${f.path}/config`, { method: 'POST', body: request })
  expect(refused.status).toBe(409)
  expect(((await refused.json()) as { error: string }).error).toBe('task-running')
  expect(await f.owner.json(`${f.path}/config-requests/${request.requestId}`)).toEqual({ state: 'failed' })
  expect(await f.calls()).toBe(0)
  expect((await f.detail()).config?.find(row => row.id === 'model')?.currentValue).toBe('small')
  // The same request is not retried as if it might have applied; a new pick goes through.
  expect((await f.owner.request(`${f.path}/config`, { method: 'POST', body: request })).status).toBe(409)
  expect(await f.owner.json(`${f.path}/config`, { method: 'POST', body: input() })).toEqual({ accepted: true })
  expect(await f.calls()).toBe(1)
})

test('confirms deferred startChoices receipts and uses effective deferred prior on consecutive mid-turn changes', async () => {
  const f = await fixture()
  let deferredValue: string | undefined = 'workspace-write'
  const origHead = f.host.host.bridge.detailHead.bind(f.host.host.bridge)
  vi.spyOn(f.host.host.bridge, 'detailHead').mockImplementation(async id => {
    const head = await origHead(id)
    if (id !== f.sessionId || !deferredValue) return head
    return {
      ...head,
      startChoices: [{ configId: 'mode', value: deferredValue, category: 'mode', label: deferredValue }],
    }
  })
  vi.spyOn(f.host.host.bridge, 'setConfig').mockImplementationOnce(async () => {
    deferredValue = 'workspace-write'
  })
  const first = { requestId: randomUUID(), configId: 'mode', value: 'workspace-write' }
  expect(await f.owner.json(`${f.path}/config`, { method: 'POST', body: first })).toEqual({ accepted: true })
  expect(await f.owner.json(`${f.path}/config-requests/${first.requestId}`)).toEqual({ state: 'applied' })

  // Second consecutive change (`workspace-write -> danger-full-access`) throws an uncertain timeout while `startChoices` stays `workspace-write`.
  vi.spyOn(f.host.host.bridge, 'setConfig').mockRejectedValueOnce(new AppError(504, 'agent-timeout', 'timed out'))
  vi.spyOn(f.host.host.bridge, 'readConfig').mockResolvedValueOnce({
    kind: 'read',
    currentValue: 'workspace-write',
    asked: false,
  })
  const second = { requestId: randomUUID(), configId: 'mode', value: 'danger-full-access' }
  expect((await f.owner.request(`${f.path}/config`, { method: 'POST', body: second })).status).toBe(503)
  // Because `prior` recorded the effective deferred `'workspace-write'` (not `'read-only'`), 核对 settles `second` as `'failed'`.
  expect(
    await f.owner.json(`${f.path}/config-requests/${second.requestId}/check`, {
      method: 'POST',
      body: { configId: 'mode', value: 'danger-full-access' },
    }),
  ).toEqual({ state: 'failed' })
})
