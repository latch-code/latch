import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, ModelServiceOffersResponse, ProviderSettings, TaskDetail } from '@latch-code/protocol'
import type { LatchPlugin } from '@latch-code/sdk'
import { FAKE_CODEX_APP_SERVER, startFakeModels, type FakeModels } from '@latch-code/testkit'
import { loopbackEndpoint } from '../src/model-service-offers.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

/** A plugin offering one service whose address the test sets. */
function offering(answer: { value: unknown }): LatchPlugin {
  return {
    id: 'local-models',
    name: 'Local models',
    version: '1.0.0',
    description: 'Runs a model service on this computer',
    activate(context) {
      context.registerModelService({
        id: 'runner',
        name: 'Local runner',
        kind: 'openai-responses',
        help: 'Start the runner first.',
        endpoint: () => {
          if (answer.value instanceof Error) throw answer.value
          return answer.value as string | undefined
        },
      })
    },
  }
}

async function host(answer: { value: unknown }, extra: Parameters<typeof startTestHost>[0] = {}): Promise<TestHost> {
  const started = await startTestHost({ demo: false, plugins: [offering(answer)], ...extra })
  cleanup.push(() => started.close())
  return started
}

async function fakeModels(): Promise<FakeModels> {
  const models = await startFakeModels({ replies: [{ text: 'from the offered service' }] })
  cleanup.push(() => models.close())
  return models
}

const OFFER = { pluginId: 'local-models', id: 'runner' }
const KEY = 'sk-test-offered-service-0123456789'

it('accepts only an explicit loopback http address as an endpoint', () => {
  expect(loopbackEndpoint('http://127.0.0.1:8080/v1')).toBe('http://127.0.0.1:8080/v1')
  expect(loopbackEndpoint('http://[::1]:8080')).toBe('http://[::1]:8080')
  for (const value of [
    'http://localhost:8080/v1',
    'https://127.0.0.1:8080/v1',
    'http://127.0.0.1/v1',
    'http://127.0.0.1:80/v1',
    'http://user:pass@127.0.0.1:8080/v1',
    'http://127.0.0.1:8080/v1?x=1',
    'http://127.0.0.1:8080/v1#x',
    'http://0x7f.1:8080/v1',
    'http://10.0.0.2:8080/v1',
    'http://127.0.0.1:99999/v1',
    `http://127.0.0.1:8080/${'a'.repeat(300)}`,
    42,
  ])
    expect(loopbackEndpoint(value)).toBeUndefined()
})

it('lists running, stopped and invalid offers, adds one only on this computer with one confirmation, and refuses offers a client invents', async () => {
  const models = await fakeModels()
  const answer: { value: unknown } = { value: undefined }
  const latch = await host(answer)
  const owner = await latch.enroll({ listener: 'unix' })
  const offers = () => owner.json<ModelServiceOffersResponse>('model-service-offers')

  expect((await offers()).offers).toEqual([
    {
      pluginId: 'local-models',
      pluginName: 'Local models',
      id: 'runner',
      name: 'Local runner',
      kind: 'openai-responses',
      requiresKey: true,
      help: 'Start the runner first.',
      state: 'stopped',
    },
  ])
  answer.value = new Error('not running')
  expect((await offers()).offers[0]!.state).toBe('stopped')
  const body = (baseURL: string) => ({
    name: 'Local runner',
    kind: 'openai-responses',
    baseURL,
    apiKey: KEY,
    models: ['fake-model'],
    defaultModel: 'fake-model',
    offer: OFFER,
  })
  for (const bad of [
    `http://localhost:${new URL(models.origin).port}/v1`,
    `https://127.0.0.1:${new URL(models.origin).port}/v1`,
    `http://user:pass@127.0.0.1:${new URL(models.origin).port}/v1`,
    'http://192.0.2.1:8080/v1',
  ]) {
    answer.value = bad
    const listed = (await offers()).offers[0]!
    expect(listed.state).toBe('invalid')
    expect(listed).not.toHaveProperty('baseURL')
    const refused = await owner.confirmed('providers', { method: 'POST', body: body(bad) })
    expect(refused.status).toBeGreaterThanOrEqual(400)
  }
  expect(latch.presence.requests).toHaveLength(0)

  const live = `${models.origin}/v1`
  answer.value = live
  expect((await offers()).offers[0]).toMatchObject({ state: 'running', baseURL: live })

  // Not from another device, even one with 管理.
  const remote = await latch.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run', 'admin'] })
  const fromRemote = await remote.request('providers', { method: 'POST', body: { ...body(live), apiKey: undefined } })
  expect(fromRemote.status).toBe(403)
  // Enrolling that device was confirmed; adding asks nothing yet.
  const asked = latch.presence.requests.length
  // A client cannot name an offer that is not there, nor one at another address or protocol.
  for (const refused of [
    { ...body(live), offer: { pluginId: 'local-models', id: 'other' } },
    { ...body(live), offer: { pluginId: 'someone-else', id: 'runner' } },
    { ...body(`${live}/other`) },
    { ...body(live), kind: 'openai-compatible' },
  ]) {
    const response = await owner.request('providers', { method: 'POST', body: refused })
    expect(response.status).toBe(409)
    expect(((await response.json()) as { error: string }).error).toBe('provider-offer-changed')
  }
  expect(latch.presence.requests).toHaveLength(asked)

  const created = await owner.confirmed('providers', { method: 'POST', body: body(live) })
  expect(created.status).toBe(201)
  const provider = ((await created.json()) as { provider: ProviderSettings }).provider
  expect(provider).toMatchObject({ offer: OFFER, baseURL: live, destination: 'confirmed', hasKey: true })
  expect(latch.presence.requests).toHaveLength(asked + 1)
  const preview = latch.presence.requests.at(-1)!.preview
  expect(preview.action).toBe('provider.confirm-origin')
  expect(preview.lines).toContainEqual({ label: '地址', value: live })
  const saved = async () =>
    (await owner.json<{ providers: ProviderSettings[] }>('providers')).providers.find(item => item.id === provider.id)
  expect((await saved())?.offer).toEqual({ ...OFFER, pluginName: 'Local models' })
  expect((await offers()).offers[0]).toMatchObject({ providerId: provider.id, state: 'running' })
  expect((await owner.json<AppSnapshot>('snapshot')).catalog?.providers.some(item => item.id === provider.id)).toBe(true)

  // Not from another device even once the address is confirmed and nothing would be asked.
  const later = await remote.request('providers', { method: 'POST', body: { ...body(live), apiKey: undefined, name: 'Remote' } })
  expect(later.status).toBe(403)
  // One saved service per offer.
  const again = await owner.request('providers', { method: 'POST', body: { ...body(live), name: 'Second' } })
  expect(again.status).toBe(409)
  expect(((await again.json()) as { error: string }).error).toBe('provider-offer-added')
  // The link is the Host's: never set or changed by a client.
  const plain = await owner.request(`providers/${provider.id}`, { method: 'PUT', body: { offer: { pluginId: 'x', id: 'y' } } })
  expect(plain.status).toBe(400)
  expect((await saved())?.offer).toEqual({ ...OFFER, pluginName: 'Local models' })
})

it('forwards a gateway Harness to the offered service with its key, stops when the offer moves or stops, and follows only the live address', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-offer-gateway-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  await mkdir(bin)
  const command = join(bin, 'codex')
  await writeFile(
    command,
    `#!/bin/sh\nexport FAKE_ACP_LOG='${join(root, 'agent.jsonl')}' FAKE_CODEX_STATE='${join(root, 'threads.json')}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
  )
  await chmod(command, 0o755)
  const first = await fakeModels()
  const second = await fakeModels()
  const answer: { value: unknown } = { value: `${first.origin}/v1` }
  const options = {
    dataDir: join(root, 'data'),
    workspaceRoot: join(root, 'project'),
    commandDirectories: () => [bin],
    loginPrograms: (name: string) => (name === 'codex' ? command : undefined),
    detectPreset: (preset: { id: string }) => (preset.id === 'codex' ? { found: true, path: command } : { found: false }),
  }
  let latch = await host(answer, options)
  let owner = await latch.enroll({ listener: 'unix' })
  const offers = async () => (await owner.json<ModelServiceOffersResponse>('model-service-offers')).offers[0]!
  const unusable = async () => (await owner.json<AppSnapshot>('snapshot')).catalog?.unusableProviders ?? []
  const created = await owner.confirmed('providers', {
    method: 'POST',
    body: {
      name: 'Local runner',
      kind: 'openai-responses',
      baseURL: `${first.origin}/v1`,
      apiKey: KEY,
      models: ['fake-model'],
      defaultModel: 'fake-model',
      offer: OFFER,
    },
  })
  expect(created.status).toBe(201)
  const provider = ((await created.json()) as { provider: ProviderSettings }).provider
  expect(
    (
      await owner.confirmed('agents', {
        method: 'POST',
        body: { id: 'codex', name: 'Codex', presetId: 'codex', command: 'codex', args: [], env: {} },
      })
    ).status,
  ).toBe(201)
  const start = () =>
    owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'codex', prompt: 'hello', requestId: randomUUID(), model: { providerId: provider.id, model: 'fake-model' } },
    })
  const detail = (id: string) => owner.json<TaskDetail>(`tasks/${id}`)
  const session = await start()
  await vi.waitFor(async () => expect((await detail(session.sessionId)).summary.status).toBe('idle'), { timeout: 10_000 })
  expect((await detail(session.sessionId)).messages.filter(message => message.role === 'assistant').map(message => message.text)).toEqual([
    'from the offered service',
  ])
  expect(first.requests).toMatchObject([{ wire: 'responses', model: 'fake-model', key: KEY }])

  // The offer now listens elsewhere: the saved service is held back and nothing goes to either port.
  answer.value = `${second.origin}/v1`
  expect(await offers()).toMatchObject({ state: 'running', baseURL: `${second.origin}/v1`, providerId: provider.id, moved: true })
  expect(await unusable()).toEqual([{ id: provider.id, name: 'Local runner', reason: 'offer-moved' }])
  expect((await owner.json<AppSnapshot>('snapshot')).catalog?.providers.some(item => item.id === provider.id)).toBe(false)
  await owner.json(`tasks/${session.sessionId}/prompt`, { method: 'POST', body: { prompt: 'again', requestId: randomUUID() } })
  await vi.waitFor(async () => expect((await detail(session.sessionId)).summary.status).toBe('failed'), { timeout: 10_000 })
  const listing = await owner.request(`providers/${provider.id}/models`, { method: 'POST', body: {} })
  expect(listing.status).toBe(409)
  expect(first.requests).toHaveLength(1)
  expect(second.requests).toHaveLength(0)

  // Only the live address, through the usual target check and confirmation; never another protocol.
  const target = { baseURL: provider.baseURL, kind: provider.kind }
  for (const refused of [
    { baseURL: `http://127.0.0.1:${new URL(second.origin).port}/v2`, expectedTarget: target, confirmOrigin: true },
    { kind: 'openai-compatible', expectedTarget: target },
  ]) {
    const response = await owner.request(`providers/${provider.id}`, { method: 'PUT', body: refused })
    expect(response.status).toBe(409)
    expect(((await response.json()) as { error: string }).error).toBe('provider-offer-owned')
  }
  const asked = latch.presence.requests.length
  // A key is bound to its origin, and the port is part of it: following the move takes the key again.
  const moved = await owner.confirmed(`providers/${provider.id}`, {
    method: 'PUT',
    body: { baseURL: `${second.origin}/v1`, apiKey: KEY, expectedTarget: target, confirmOrigin: true },
  })
  expect(moved.status).toBe(200)
  expect(latch.presence.requests).toHaveLength(asked + 1)
  expect(latch.presence.requests.at(-1)!.preview.lines).toContainEqual({ label: '地址', value: `${second.origin}/v1` })
  expect(await unusable()).toEqual([])
  const next = await start()
  await vi.waitFor(async () => expect((await detail(next.sessionId)).summary.status).toBe('idle'), { timeout: 10_000 })
  expect(second.requests).toMatchObject([{ wire: 'responses', key: KEY }])
  expect(first.requests).toHaveLength(1)

  // The plugin turned off: kept, held back; turned on again: usable as before.
  expect((await owner.request('plugins/local-models', { method: 'POST', body: { enabled: false } })).status).toBe(200)
  expect(await unusable()).toEqual([{ id: provider.id, name: 'Local runner', reason: 'offer-stopped' }])
  expect((await owner.json<{ providers: ProviderSettings[] }>('providers')).providers.map(item => item.id)).toContain(provider.id)
  expect((await owner.request('plugins/local-models', { method: 'POST', body: { enabled: true } })).status).toBe(200)
  expect(await offers()).toMatchObject({ state: 'running', providerId: provider.id })
  expect(await unusable()).toEqual([])
  // After a restart the link is read back and the offer read before anything asks: usable at once.
  await latch.close()
  latch = await host(answer, options)
  owner = await latch.enroll({ listener: 'unix' })
  expect(await unusable()).toEqual([])
  // Stopped where it was: held back again.
  answer.value = undefined
  expect((await offers()).state).toBe('stopped')
  expect(await unusable()).toEqual([{ id: provider.id, name: 'Local runner', reason: 'offer-stopped' }])
})
