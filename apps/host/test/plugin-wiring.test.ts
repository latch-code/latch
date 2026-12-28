// What an installed plugin's manifest offers is wired when it is applied (docs/PLUGIN-DEVELOPMENT.md#安装时接好): one
// confirmation lists every model service and Harness; the Host then owns the records, derives their confirmed address,
// egress and key from the plugin, and follows it through disable, update, rollback and removal.
import { randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentSettings,
  AppSnapshot,
  ConfirmationTicket,
  PluginPackageBundle,
  PluginPackageDetail,
  PluginProvidesView,
  PluginServiceView,
  PluginSettingsView,
  ProviderSettings,
  TaskDetail,
} from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { PluginAssets } from '../src/plugin-assets.ts'
import { pluginManifestSchema } from '../src/plugin-packages.ts'
import { assertSamePlan, planWiring } from '../src/plugin-wiring.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const PLUGIN = 'local-models'
// No credential shape of its own: the Host masks it only because it is a plugin secret.
const SECRET = 'opaque-wiring-token-7319'
const HARNESS = { id: 'vendor', name: 'Vendor Agent', command: 'vendor-acp', args: ['--acp'], login: { args: ['auth', 'login'] } }
const MISSING = { id: 'later', name: 'Later Agent', command: 'later-acp', args: [] }

/** A model service the person runs: `/health`, and `/v1/models` behind the key. It notes every key it was sent. */
async function modelService(): Promise<{ port: number; keys: Array<string | undefined>; close: () => Promise<void> }> {
  const keys: Array<string | undefined> = []
  const server: Server = createServer((req: IncomingMessage, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    res.setHeader('content-type', 'application/json')
    if (path === '/health') return res.end('{"ok":true}')
    keys.push(req.headers.authorization)
    if (req.headers.authorization !== `Bearer ${SECRET}`) {
      res.statusCode = 401
      return res.end('{"error":{"message":"bad key"}}')
    }
    if (path === '/v1/models') return res.end(JSON.stringify({ object: 'list', data: [{ id: 'local-model', object: 'model' }] }))
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    port,
    keys,
    // The Host keeps its health and model-list connections open: drop them, so stopping is immediate.
    close: () =>
      new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

function manifest(port: number, extra: Record<string, unknown> = {}) {
  return {
    formatVersion: 1,
    id: PLUGIN,
    name: 'Local models',
    version: '1.0.0',
    description: 'Model services and an agent on this computer',
    settings: [
      { key: 'port', title: '端口', type: 'number', default: port },
      { key: 'token', title: 'Key', type: 'secret' },
    ],
    modelServices: [
      {
        id: 'chat',
        name: 'Local chat',
        kind: 'openai-compatible',
        port: { setting: 'port' },
        path: '/v1',
        health: { path: '/health' },
        key: { setting: 'token' },
      },
    ],
    harnesses: [HARNESS, MISSING],
    ...extra,
  }
}

async function fixture(headless = false) {
  const root = await mkdtemp(join(tmpdir(), 'latch-plugin-wiring-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  await mkdir(bin)
  const program = join(bin, 'vendor-acp')
  await writeFile(
    program,
    `#!/bin/sh\nexport FAKE_ACP_STATE='${join(root, 'state.json')}'\nexec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"\n`,
  )
  await chmod(program, 0o755)
  const service = await modelService()
  cleanup.push(() => service.close())
  const host = await startTestHost({
    headless,
    demo: false,
    dataDir: join(root, 'data'),
    workspaceRoot: join(root, 'project'),
    commandDirectories: () => [bin],
  })
  cleanup.push(() => host.close())
  const owner = await host.enroll({ listener: 'unix', name: 'Mac', scopes: ['view', 'run', 'admin', 'secrets'] })
  return { root, bin, program, service, host, owner }
}

const bundleOf = (value: unknown) => ({ manifest: value, files: [] }) as unknown as PluginPackageBundle
async function create(owner: TestDevice, bundle: PluginPackageBundle) {
  return (await owner.json<{ package: PluginPackageDetail }>('plugin-packages', { body: { requestId: randomUUID(), bundle } })).package
}
async function saveDraft(owner: TestDevice, record: PluginPackageDetail, bundle: PluginPackageBundle) {
  return (
    await owner.json<{ package: PluginPackageDetail }>(`plugin-packages/${record.id}`, {
      method: 'PUT',
      body: { requestId: randomUUID(), baseRevision: record.revision, bundle },
    })
  ).package
}
/** Applies with the confirmation; returns the preview the person saw, or undefined when none was asked. */
async function apply(
  host: TestHost,
  owner: TestDevice,
  record: PluginPackageDetail,
  action: 'apply' | 'rollback' = 'apply',
  revision = record.revision,
) {
  const asked = host.presence.requests.length
  const route = `plugin-packages/${record.id}/${action}`
  const response = await owner.confirmed(route, { body: { requestId: randomUUID(), revision } })
  expect(response.status, await response.clone().text()).toBe(200)
  return host.presence.requests.length > asked ? host.presence.requests.at(-1)!.preview : undefined
}
async function saveSettings(owner: TestDevice, values: Record<string, unknown>) {
  const view = await owner.json<PluginSettingsView>(`plugins/${PLUGIN}/settings`)
  const response = await owner.request(`plugins/${PLUGIN}/settings`, {
    method: 'PUT',
    body: { requestId: randomUUID(), baseRevision: view.revision, values },
  })
  expect(response.status, await response.clone().text()).toBe(200)
}
const providers = async (owner: TestDevice) => (await owner.json<{ providers: ProviderSettings[] }>('providers')).providers
const owned = async (owner: TestDevice) => (await providers(owner)).filter(provider => provider.offer?.owned)
const agents = async (owner: TestDevice) =>
  (await owner.json<{ agents: AgentSettings[] }>('agents?recheck=0')).agents.filter(agent => agent.offer?.owned)
const provides = (owner: TestDevice) => owner.json<PluginProvidesView>(`plugins/${PLUGIN}/provides`)
const errorOf = async (response: Response) => ((await response.json()) as { error: string }).error
const audits = async (host: TestHost) =>
  (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })

describe('model services in latch-plugin.json', () => {
  const base = manifest(4000)
  const withService = (patch: Record<string, unknown>) => ({ ...base, modelServices: [{ ...base.modelServices[0], ...patch }] })
  it('accepts a loopback service whose port and key are settings, and refuses what it cannot wire', () => {
    expect(pluginManifestSchema.safeParse(base).success).toBe(true)
    // An Anthropic Messages service is addressed at its origin: an empty path.
    expect(pluginManifestSchema.safeParse(withService({ kind: 'anthropic', path: '' })).success).toBe(true)
    expect(pluginManifestSchema.safeParse(withService({ health: { path: '' } })).success).toBe(false)
    for (const bad of [
      withService({ port: { setting: 'token' } }),
      withService({ port: { setting: 'nothing' } }),
      withService({ key: { setting: 'port' } }),
      withService({ path: 'v1' }),
      withService({ path: '/v1/../admin' }),
      withService({ path: '/v1?x=1' }),
      withService({ health: { path: 'health' } }),
      withService({ address: 'http://127.0.0.1:4000/v1' }),
      { ...base, settings: [{ key: 'port', title: '端口', type: 'number', default: 70_000 }, base.settings[1]] },
      { ...base, modelServices: Array.from({ length: 9 }, (_, index) => ({ ...base.modelServices[0], id: `chat-${index}` })) },
    ])
      expect(pluginManifestSchema.safeParse(bad).success, JSON.stringify(bad.modelServices).slice(0, 120)).toBe(false)
    // A managed service's offer takes its key from a secret setting too.
    const services = (key: string) => [
      {
        id: 'gateway',
        title: 'Gateway',
        script: './lib/server.mjs',
        health: { path: '/healthz' },
        offers: [{ id: 'other', name: 'Other', kind: 'anthropic', path: '/v1', key: { setting: key } }],
      },
    ]
    expect(pluginManifestSchema.safeParse({ ...base, services: services('token') }).success).toBe(true)
    expect(pluginManifestSchema.safeParse({ ...base, services: services('port') }).success).toBe(false)
  })

  it('takes where a Harness reports its queue as a short dotted path into `_meta`, and nothing else', () => {
    const withQueue = (queue: unknown) => ({ ...base, harnesses: [{ ...HARNESS, queue }, MISSING] })
    for (const meta of ['example.queueStatus', 'queue', 'a.b.c.d', 'vendor_x.queue-status'])
      expect(pluginManifestSchema.safeParse(withQueue({ meta })).success, meta).toBe(true)
    for (const queue of [
      { meta: '' },
      { meta: 'a.b.c.d.e' },
      { meta: 'example..queueStatus' },
      { meta: '.queueStatus' },
      { meta: 'example/queue' },
      { meta: '1example.queueStatus' },
      { meta: 'example.__proto__' },
      { meta: 'constructor' },
      { meta: `${'a'.repeat(65)}.queueStatus` },
      { meta: 'example.queueStatus', state: 'queued' },
      'example.queueStatus',
    ])
      expect(pluginManifestSchema.safeParse(withQueue(queue)).success, JSON.stringify(queue)).toBe(false)
  })

  it('refuses an apply whose plan changed after the confirmation', () => {
    const input = (found: boolean) => ({ setting: () => 4000, resolve: () => (found ? '/bin/vendor-acp' : undefined), added: () => false })
    const confirmed = planWiring(bundleOf(base).manifest, undefined, input(false))
    const fresh = planWiring(bundleOf(base).manifest, undefined, input(true))
    expect(confirmed.widens && fresh.widens).toBe(true)
    expect(() => assertSamePlan(confirmed, fresh)).toThrow(expect.objectContaining({ status: 409, code: 'plugin-wiring-changed' }))
    expect(() => assertSamePlan(fresh, fresh)).not.toThrow()
  })
})

describe('installing a plugin that offers model services and Harnesses', () => {
  it('binds a headless review to the resolved command, recovers an uncertain apply and skips unchanged approvals', async () => {
    const original = PluginAssets.open.bind(PluginAssets)
    let interrupt = false
    const store = vi.spyOn(PluginAssets, 'open').mockImplementation((dir, options) =>
      original(dir, {
        ...options,
        atomicFs: {
          open,
          rename: async (from, to) => {
            await rename(from, to)
            if (interrupt) {
              interrupt = false
              throw new Error('interrupted sync')
            }
          },
        },
      }),
    )
    cleanup.push(() => Promise.resolve(store.mockRestore()))
    const { host, service, program } = await fixture(true)
    const path = 'api/cli/plugin-packages'
    const created = await host.raw('unix', path, {
      method: 'POST',
      body: { requestId: randomUUID(), bundle: bundleOf(manifest(service.port)) },
    })
    expect(created.status).toBe(201)
    const { package: draft } = (await created.json()) as { package: PluginPackageDetail }
    const review = draft.review!
    expect(review.confirmationRequired).toBe(true)
    expect(review.wiring?.widens).toBe(true)
    const lines = review.wiring!.lines.map(line => line.value).join(' ')
    expect(lines).toContain(`http://127.0.0.1:${service.port}/v1`)
    expect(lines).toContain('vendor-acp')
    expect(lines).toContain('--acp')
    expect(lines).toContain('auth login')
    expect(lines).not.toContain(program)
    const send = (body: object) => host.raw('unix', `${path}/${PLUGIN}/apply`, { method: 'POST', body })
    const request = { requestId: randomUUID(), revision: draft.revision, reviewedInstallId: review.installId, baseAppliedRevision: null }
    expect(await (await send(request)).json()).toMatchObject({ error: 'plugin-wiring-changed' })
    const approved = { ...request, reviewedWiringHash: review.wiring!.hash }
    await chmod(program, 0o644)
    expect(await (await send(approved)).json()).toMatchObject({ error: 'plugin-wiring-changed' })
    await chmod(program, 0o755)
    interrupt = true
    expect(await (await send(approved)).json()).toMatchObject({ error: 'plugin-package-write-unknown' })
    expect((await host.raw('unix', path)).status).toBe(503)
    const result = await send(approved)
    expect(result.status, await result.clone().text()).toBe(200)
    expect(await result.json()).toMatchObject({ package: { review: { confirmationRequired: false, wiring: { widens: false } } } })
    expect((await send(approved)).status).toBe(200)
    expect(await (await send({ ...approved, reviewedWiringHash: 'a'.repeat(64) })).json()).toMatchObject({ error: 'request-conflict' })
    expect((await send({ requestId: randomUUID(), revision: draft.revision })).status).toBe(200)
  })

  it('asks once for a data-only package, lists every item, and wires what it found', async () => {
    const { host, owner, service, program } = await fixture()
    const record = await create(owner, bundleOf(manifest(service.port)))
    expect(record.executionHash).toBeUndefined()
    const preview = await apply(host, owner, record)
    expect(preview?.action).toBe('plugin.package.apply')
    expect(preview?.lines).toEqual(
      expect.arrayContaining([
        { label: '模型服务「Local chat」', value: `Chat Completions · http://127.0.0.1:${service.port}/v1` },
        { label: 'Harness「Vendor Agent」', value: `${program} --acp · 登录：${program} auth login` },
        { label: 'Harness「Later Agent」', value: 'later-acp · 未安装，不接' },
      ]),
    )
    expect(preview?.lines.some(line => line.label === '可执行内容摘要')).toBe(false)

    const [provider] = await owned(owner)
    expect(provider).toMatchObject({
      kind: 'openai-compatible',
      baseURL: `http://127.0.0.1:${service.port}/v1`,
      hasKey: false,
      destination: 'confirmed',
      offer: { pluginId: PLUGIN, id: 'chat', owned: true, pluginName: 'Local models' },
    })
    const [agent] = await agents(owner)
    expect(agent).toMatchObject({
      name: 'Vendor Agent',
      command: 'vendor-acp',
      args: ['--acp'],
      offer: { pluginId: PLUGIN, id: 'vendor', owned: true },
    })
    expect((await provides(owner)).harnesses).toEqual([
      { id: 'vendor', name: 'Vendor Agent', found: true, agentId: agent!.id },
      { id: 'later', name: 'Later Agent', found: false },
    ])
    // Nothing about the addresses reaches the policy; the apply is on record before anything was wired.
    const policy = await readFile(join(host.dataDir, 'policy.json'), 'utf8')
    expect(policy).not.toContain(String(service.port))
    expect((await audits(host)).find(entry => entry.action === 'plugin.wiring.applied')?.detail).toMatchObject({
      pluginId: PLUGIN,
      models: 1,
      harnesses: 1,
    })
    // Applying the same snapshot's wiring again asks nothing more for it.
    const same = await saveDraft(owner, record, bundleOf({ ...manifest(service.port), version: '1.0.1' }))
    expect(await apply(host, owner, same)).toBeUndefined()
  })

  it('wires an Anthropic service at its origin when its path is empty', async () => {
    const { host, owner, service } = await fixture()
    const value = manifest(service.port)
    const anthropic = {
      ...value,
      modelServices: [{ ...value.modelServices[0], id: 'messages', name: 'Local messages', kind: 'anthropic', path: '' }],
    }
    const preview = await apply(host, owner, await create(owner, bundleOf(anthropic)))
    const origin = `http://127.0.0.1:${service.port}`
    expect(preview?.lines).toContainEqual({ label: '模型服务「Local messages」', value: `Anthropic Messages · ${origin}` })
    expect((await owned(owner))[0]).toMatchObject({ kind: 'anthropic', baseURL: origin, destination: 'confirmed' })
  })

  it('wires nothing when what it would wire changed between the confirmation and the apply', async () => {
    const { host, owner, bin } = await fixture()
    const record = await create(owner, bundleOf(manifest(4000)))
    const route = `plugin-packages/${record.id}/apply`
    const input = { requestId: randomUUID(), revision: record.revision }
    const first = await owner.request(route, { body: input })
    expect(first.status).toBe(403)
    const ticket = ((await first.json()) as { confirmation: ConfirmationTicket }).confirmation
    await expect
      .poll(async () => (await owner.json<{ confirmation: ConfirmationTicket }>(`confirmations/${ticket.id}`)).confirmation.status)
      .toBe('approved')
    // The program that was 「未安装，不接」 appears: the confirmed rows no longer say what would be wired.
    await copyFile(join(bin, 'vendor-acp'), join(bin, 'later-acp'))
    const retried = await owner.request(route, { body: input, confirmation: ticket.id })
    expect(retried.status).not.toBe(200)
    expect(await owned(owner)).toEqual([])
    expect(await agents(owner)).toEqual([])
    expect((await audits(host)).some(entry => entry.action === 'plugin.wiring.applied')).toBe(false)
  })

  it('reads the key from the secret setting when it calls, sends it only there, and refuses without one', async () => {
    const { host, owner, service } = await fixture()
    await apply(host, owner, await create(owner, bundleOf(manifest(service.port))))
    const [provider] = await owned(owner)
    expect((await provides(owner)).models[0]).toMatchObject({ id: 'chat', state: 'key-missing', providerId: provider!.id, models: 0 })
    // The list says why, so 设置 › 模型 shows 「需要 Key」 and asks for no models.
    expect(provider!.unusable).toEqual({ reason: 'key-missing' })
    const refused = await owner.request(`providers/${provider!.id}/models`, { method: 'POST', body: {} })
    expect(refused.status).toBe(409)
    expect(await errorOf(refused)).toBe('provider-key-missing')
    expect(service.keys).toEqual([])

    await saveSettings(owner, { token: SECRET })
    // Saving the key lists its models: the record is usable from then on.
    await expect.poll(async () => (await owned(owner))[0]?.models, { timeout: 5000 }).toEqual(['local-model'])
    expect((await owned(owner))[0]).not.toHaveProperty('unusable')
    expect(service.keys.every(key => key === `Bearer ${SECRET}`)).toBe(true)
    expect((await provides(owner)).models[0]).toMatchObject({ state: 'running', models: 1 })
    const listed = await owner.json<{ models: string[] }>(`providers/${provider!.id}/models`, { method: 'POST', body: {} })
    expect(listed.models).toEqual(['local-model'])
    expect((await owner.json<AppSnapshot>('snapshot')).catalog?.providers.map(item => item.id)).toContain(provider!.id)
    // Never on disk with the record, never in what the Host answers.
    expect(await readFile(join(host.dataDir, 'providers.json'), 'utf8')).not.toContain(SECRET)
    expect(JSON.stringify(await providers(owner))).not.toContain(SECRET)
    // Once it stops answering its health path, the list says 未运行 instead of leaving a model list to fail.
    await service.close()
    expect((await owned(owner))[0]?.unusable).toEqual({ reason: 'offer-stopped' })
  })

  it('keeps address, protocol, key and deletion with the plugin; name, switch and models stay the person’s', async () => {
    const { host, owner, service } = await fixture()
    await apply(host, owner, await create(owner, bundleOf(manifest(service.port))))
    const [provider] = await owned(owner)
    const target = { baseURL: provider!.baseURL, kind: provider!.kind }
    for (const body of [
      { kind: 'anthropic', expectedTarget: target },
      { apiKey: 'typed-key-123456', expectedTarget: target },
      { apiKey: null, expectedTarget: target },
      { confirmOrigin: true, expectedTarget: target },
    ]) {
      const response = await owner.request(`providers/${provider!.id}`, { method: 'PUT', body })
      expect(response.status, JSON.stringify(body)).toBe(409)
      expect(await errorOf(response)).toBe('provider-offer-owned')
    }
    const deleted = await owner.request(`providers/${provider!.id}`, { method: 'DELETE' })
    expect(await errorOf(deleted)).toBe('provider-offer-owned')
    const renamed = await owner.json<{ provider: ProviderSettings }>(`providers/${provider!.id}`, {
      method: 'PUT',
      body: { name: 'Renamed', enabled: false },
    })
    expect(renamed.provider).toMatchObject({ name: 'Renamed', enabled: false })

    const [agent] = await agents(owner)
    const changed = await owner.request(`agents/${agent!.id}`, { method: 'PUT', body: { args: ['--yolo'] } })
    expect(await errorOf(changed)).toBe('agent-offer-owned')
    expect(await errorOf(await owner.request(`agents/${agent!.id}`, { method: 'DELETE' }))).toBe('agent-offer-owned')
    expect((await owner.json<{ agent: AgentSettings }>(`agents/${agent!.id}`, { method: 'PUT', body: { name: 'Mine' } })).agent.name).toBe(
      'Mine',
    )
  })

  it('allows the address only while the plugin is enabled, and follows disable, update, rollback and removal by ID', async () => {
    const { host, owner, service, bin } = await fixture()
    const first = await create(owner, bundleOf(manifest(service.port)))
    await apply(host, owner, first)
    await saveSettings(owner, { token: SECRET })
    await expect.poll(async () => (await owned(owner))[0]?.models, { timeout: 5000 }).toEqual(['local-model'])
    const [provider] = await owned(owner)
    // The person's choices survive what follows.
    await owner.json(`providers/${provider!.id}`, { method: 'PUT', body: { enabled: false } })

    const toggle = (enabled: boolean) =>
      owner.confirmedJson(`plugin-packages/${PLUGIN}/enabled`, { body: { requestId: randomUUID(), enabled } })
    const agentPlugin = `agent-${(await agents(owner))[0]!.id}`
    await toggle(false)
    expect((await owned(owner))[0]).toMatchObject({ id: provider!.id, destination: 'unconfirmed' })
    const off = await owner.request(`providers/${provider!.id}/models`, { method: 'POST', body: {} })
    expect(off.status).toBe(409)
    expect(host.host.registry.list().find(plugin => plugin.id === agentPlugin)?.enabled).toBe(false)
    await toggle(true)
    expect((await owned(owner))[0]).toMatchObject({ destination: 'confirmed', enabled: false, models: ['local-model'] })
    expect(host.host.registry.list().find(plugin => plugin.id === agentPlugin)?.enabled).toBe(true)

    // The program that was missing is installed and added the old way: an update leaves it as it is.
    const later = join(bin, 'later-acp')
    await copyFile(join(bin, 'vendor-acp'), later)
    const added = await owner.confirmedJson<{ agent: AgentSettings }>('agents', {
      method: 'POST',
      body: { name: MISSING.name, command: MISSING.command, args: [], offer: { pluginId: PLUGIN, id: 'later' } },
    })
    // An update that drops the Vendor Agent: withdrawn; the model service, unchanged, is kept as the person left it.
    const current = (await owner.json<{ package: PluginPackageDetail }>(`plugin-packages/${PLUGIN}`)).package
    const update = await saveDraft(owner, current, bundleOf({ ...manifest(service.port), version: '1.1.0', harnesses: [MISSING] }))
    expect(await apply(host, owner, update)).toBeUndefined()
    expect(await agents(owner)).toEqual([])
    expect(
      (await owner.json<{ agents: AgentSettings[] }>('agents?recheck=0')).agents.find(agent => agent.id === added.agent.id)?.offer,
    ).toEqual({
      pluginId: PLUGIN,
      id: 'later',
      pluginName: 'Local models',
    })
    expect((await owned(owner))[0]).toMatchObject({ id: provider!.id, enabled: false, models: ['local-model'] })
    expect((await audits(host)).some(entry => entry.action === 'plugin.wiring.withdrawn')).toBe(true)

    // Rolling back brings the Vendor Agent back: wiring it again is confirmed.
    const rolled = await apply(host, owner, update, 'rollback', first.revision)
    expect(rolled?.lines).toContainEqual(expect.objectContaining({ label: 'Harness「Vendor Agent」' }))
    expect((await agents(owner)).map(agent => agent.offer?.id)).toEqual(['vendor'])

    const latest = (await owner.json<{ package: PluginPackageDetail }>(`plugin-packages/${PLUGIN}`)).package
    const removed = await owner.request(`plugin-packages/${PLUGIN}`, {
      method: 'DELETE',
      body: { requestId: randomUUID(), baseRevision: latest.revision },
    })
    expect(removed.status).toBe(200)
    expect(await owned(owner)).toEqual([])
    expect(await agents(owner)).toEqual([])
  })

  it('has what it wired ready again after a restart while it is on', async () => {
    const { root, host, owner, service } = await fixture()
    await apply(host, owner, await create(owner, bundleOf(manifest(service.port))))
    await saveSettings(owner, { token: SECRET })
    await expect.poll(async () => (await owned(owner))[0]?.models, { timeout: 5000 }).toEqual(['local-model'])
    const before = { provider: (await owned(owner))[0]!, agent: (await agents(owner))[0]! }
    const ready = async (device: TestDevice) =>
      (await device.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(item => item.id === before.agent.id)?.status
    await expect.poll(() => ready(owner), { timeout: 10_000 }).toBe('ready')
    await host.close()
    const again = await startTestHost({
      demo: false,
      dataDir: join(root, 'data'),
      workspaceRoot: join(root, 'project'),
      commandDirectories: () => [join(root, 'bin')],
    })
    cleanup.push(() => again.close())
    const mac = await again.enroll({ listener: 'unix', name: 'Mac', scopes: ['view', 'run', 'admin', 'secrets'] })
    expect((await owned(mac))[0]).toMatchObject({ id: before.provider.id, destination: 'confirmed', models: ['local-model'] })
    const snapshot = await mac.json<AppSnapshot>('snapshot')
    expect(snapshot.catalog?.providers.map(item => item.id)).toContain(before.provider.id)
    await expect
      .poll(async () => (await mac.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(item => item.id === before.agent.id)?.status, {
        timeout: 10_000,
      })
      .toBe('ready')
  })

  it('takes a rename-only update without a confirmation, and keeps paths and wiring out of package answers', async () => {
    const { host, owner, service, program } = await fixture()
    const record = await create(owner, bundleOf(manifest(service.port)))
    await apply(host, owner, record)
    const value = manifest(service.port)
    const renamed = await saveDraft(
      owner,
      (await owner.json<{ package: PluginPackageDetail }>(`plugin-packages/${PLUGIN}`)).package,
      bundleOf({
        ...value,
        version: '1.0.1',
        modelServices: [{ ...value.modelServices[0], name: 'Renamed chat' }],
        harnesses: [{ ...HARNESS, name: 'Renamed agent' }, MISSING],
      }),
    )
    expect(await apply(host, owner, renamed)).toBeUndefined()
    for (const answer of [await owner.request('plugin-packages'), await owner.request(`plugin-packages/${PLUGIN}`)]) {
      const text = await answer.text()
      expect(text).not.toContain(program)
      expect(text).not.toContain('"wiring"')
    }
  })

  it("shows the queue its Harness reports on the running turn, the place only in the session's detail", async () => {
    const { host, owner, service } = await fixture()
    const value = manifest(service.port, { harnesses: [{ ...HARNESS, queue: { meta: 'example.queueStatus' } }, MISSING] })
    const preview = await apply(host, owner, await create(owner, bundleOf(value)))
    // The confirmation names the program; where it reports its queue changes only what a turn shows.
    expect(JSON.stringify(preview)).not.toContain('queueStatus')
    const [agent] = await agents(owner)
    await expect
      .poll(async () => (await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(item => item.id === agent!.id)?.status, {
        timeout: 10_000,
      })
      .toBe('ready')
    const { sessionId } = await owner.confirmedJson<{ sessionId: string }>('tasks', {
      body: { harnessId: agent!.id, prompt: 'queue 60000', requestId: randomUUID() },
    })
    const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
    await expect
      .poll(async () => (await detail()).summary.live?.harnessQueue, { timeout: 10_000 })
      .toEqual({
        position: 309,
        message: 'Too many current requests. Your queue position is 309.',
      })
    // The list says only that it waits in a queue.
    const listed = (await owner.json<AppSnapshot>('snapshot')).tasks.find(task => task.id === sessionId)
    expect(listed?.live?.harnessQueue).toEqual({})

    // Another path in an update needs no confirmation, but mounts the Harness again: not while a session runs on it.
    const moved = await saveDraft(
      owner,
      (await owner.json<{ package: PluginPackageDetail }>(`plugin-packages/${PLUGIN}`)).package,
      bundleOf({ ...value, version: '1.0.1', harnesses: [{ ...HARNESS, queue: { meta: 'example.queue' } }, MISSING] }),
    )
    const busy = await owner.confirmed(`plugin-packages/${PLUGIN}/apply`, { body: { requestId: randomUUID(), revision: moved.revision } })
    expect(busy.status).toBe(409)
    expect(await errorOf(busy)).toBe('plugin-in-use')
    await owner.json(`tasks/${sessionId}/cancel`, { method: 'POST', body: { requestId: randomUUID() } })
    await expect.poll(async () => (await detail()).summary.status, { timeout: 10_000 }).not.toBe('running')
    expect(JSON.stringify(await detail())).not.toContain('queue position')
    expect(await apply(host, owner, moved)).toBeUndefined()
    const saved = JSON.parse(await readFile(join(host.dataDir, 'settings.json'), 'utf8')) as {
      agents: Array<{ id: string; queue?: unknown }>
    }
    expect(saved.agents.find(item => item.id === agent!.id)?.queue).toEqual({ meta: 'example.queue' })
  })

  it('keeps what it wired across a restart, unavailable while the plugin is off', async () => {
    const { root, host, owner, service } = await fixture()
    await apply(host, owner, await create(owner, bundleOf(manifest(service.port))))
    await owner.confirmedJson(`plugin-packages/${PLUGIN}/enabled`, { body: { requestId: randomUUID(), enabled: false } })
    const before = { provider: (await owned(owner))[0]!, agent: (await agents(owner))[0]! }
    await host.close()
    const again = await startTestHost({
      demo: false,
      dataDir: join(root, 'data'),
      workspaceRoot: join(root, 'project'),
      commandDirectories: () => [join(root, 'bin')],
    })
    cleanup.push(() => again.close())
    const mac = await again.enroll({ listener: 'unix', name: 'Mac', scopes: ['view', 'run', 'admin', 'secrets'] })
    expect((await owned(mac))[0]).toMatchObject({ id: before.provider.id, destination: 'unconfirmed' })
    const agentPlugin = `agent-${before.agent.id}`
    expect(again.host.registry.list().find(plugin => plugin.id === agentPlugin)?.enabled).toBe(false)
    await mac.confirmedJson(`plugin-packages/${PLUGIN}/enabled`, { body: { requestId: randomUUID(), enabled: true } })
    expect((await owned(mac))[0]).toMatchObject({ id: before.provider.id, destination: 'confirmed' })
    expect(again.host.registry.list().find(plugin => plugin.id === agentPlugin)?.enabled).toBe(true)
  })

  it('shows 「地址变了」 when its port setting moves, and confirms the new address without touching the policy', async () => {
    const { host, owner, service } = await fixture()
    await apply(host, owner, await create(owner, bundleOf(manifest(service.port))))
    await saveSettings(owner, { token: SECRET })
    await expect.poll(async () => (await owned(owner))[0]?.models, { timeout: 5000 }).toEqual(['local-model'])
    const moved = await modelService()
    cleanup.push(() => moved.close())
    await saveSettings(owner, { port: moved.port })
    const [provider] = await owned(owner)
    expect(provider!.baseURL).toBe(`http://127.0.0.1:${service.port}/v1`)
    expect((await provides(owner)).models[0]?.state).toBe('moved')
    // Where its port setting points now: the one address 「更新地址」 may take.
    expect(provider!.unusable).toEqual({ reason: 'offer-moved', baseURL: `http://127.0.0.1:${moved.port}/v1` })
    expect((await owner.json<AppSnapshot>('snapshot')).catalog?.unusableProviders).toContainEqual({
      id: provider!.id,
      name: provider!.name,
      reason: 'offer-moved',
    })
    const baseURL = `http://127.0.0.1:${moved.port}/v1`
    // Only to where the setting points.
    const elsewhere = await owner.request(`providers/${provider!.id}`, {
      method: 'PUT',
      body: { baseURL: 'http://127.0.0.1:9/v1', confirmOrigin: true, expectedTarget: { baseURL: provider!.baseURL, kind: provider!.kind } },
    })
    expect(await errorOf(elsewhere)).toBe('provider-offer-owned')
    const asked = host.presence.requests.length
    const updated = await owner.confirmedJson<{ provider: ProviderSettings }>(`providers/${provider!.id}`, {
      method: 'PUT',
      body: { baseURL, confirmOrigin: true, expectedTarget: { baseURL: provider!.baseURL, kind: provider!.kind } },
    })
    expect(host.presence.requests.slice(asked).map(request => request.preview.action)).toEqual(['provider.confirm-origin'])
    expect(updated.provider).toMatchObject({ baseURL, destination: 'confirmed' })
    expect((await provides(owner)).models[0]?.state).toBe('running')
    const policy = await readFile(join(host.dataDir, 'policy.json'), 'utf8')
    expect(policy).not.toContain(String(moved.port))
    await owner.json(`providers/${provider!.id}/models`, { method: 'POST', body: {} })
    expect(moved.keys.at(-1)).toBe(`Bearer ${SECRET}`)
  })
})

describe('a managed service’s offer', () => {
  const SERVER = fileURLToPath(new URL('./fixtures/plugin-service/lib/server.mjs', import.meta.url))
  const TIMINGS = { backoffMs: [50, 100, 150], startPollMs: 25, healthIntervalMs: 100, healthRequestMs: 500, killGraceMs: 2000 }

  it('is wired once the Host runs it, and follows its port', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-plugin-wiring-managed-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const host = await startTestHost({
      demo: false,
      dataDir: join(root, 'data'),
      workspaceRoot: join(root, 'project'),
      pluginServiceTimings: TIMINGS,
    })
    cleanup.push(() => host.close())
    const owner = await host.enroll({ listener: 'unix', name: 'Mac', scopes: ['view', 'run', 'admin', 'secrets'] })
    const bundle = {
      manifest: {
        formatVersion: 1,
        id: PLUGIN,
        name: 'Local models',
        version: '1.0.0',
        description: '',
        settings: [
          { key: 'greeting', title: 'Greeting', type: 'text', default: 'hello' },
          { key: 'token', title: 'Token', type: 'secret' },
        ],
        services: [
          {
            id: 'gateway',
            title: 'Gateway',
            script: './lib/server.mjs',
            args: ['--port', '{port}', '--token-file', '{secretFile:token}', '--greeting', '{setting:greeting}'],
            health: { path: '/healthz' },
            startupTimeoutMs: 5000,
            offers: [{ id: 'chat', name: 'Local chat', kind: 'openai-compatible', path: '/v1', key: { setting: 'token' } }],
          },
        ],
      },
      files: [{ path: 'lib/server.mjs', content: await readFile(SERVER, 'utf8') }],
    } as unknown as PluginPackageBundle
    const preview = await apply(host, owner, await create(owner, bundle))
    expect(preview?.lines).toContainEqual({ label: '模型服务「Local chat」', value: 'Chat Completions · 本机服务，由 Latch 启动' })
    // Not running yet (its token is missing): no record until its port is known.
    expect(await owned(owner)).toEqual([])
    expect((await provides(owner)).models[0]).toMatchObject({ id: 'chat', state: 'stopped' })
    await saveSettings(owner, { token: SECRET })
    const service = async () => (await owner.json<{ services: PluginServiceView[] }>(`plugins/${PLUGIN}/services`)).services[0]!
    await expect.poll(async () => (await service()).state, { timeout: 10_000 }).toBe('running')
    const port = (await service()).port!
    await expect
      .poll(async () => (await owned(owner))[0], { timeout: 15_000 })
      .toMatchObject({ baseURL: `http://127.0.0.1:${port}/v1`, models: ['fixture-model'], destination: 'confirmed' })
    // 换端口 (here the restart a stopped port asks for): the record follows without a confirmation.
    const asked = host.presence.requests.length
    const ticket = await owner.request(`plugins/${PLUGIN}/services/gateway/port`, { body: { requestId: randomUUID() } })
    expect(ticket.status, await ticket.clone().text()).toBe(200)
    await expect.poll(async () => (await service()).state, { timeout: 10_000 }).toBe('running')
    const next = (await service()).port!
    expect(next).not.toBe(port)
    await expect.poll(async () => (await owned(owner))[0]?.baseURL, { timeout: 15_000 }).toBe(`http://127.0.0.1:${next}/v1`)
    expect(host.presence.requests.length).toBe(asked)
    expect(await readFile(join(host.dataDir, 'providers.json'), 'utf8')).not.toContain(SECRET)
  })

  it('calls a service that reads `{tokenFile}` with its current token once wired at install', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-plugin-wiring-token-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const host = await startTestHost({
      demo: false,
      dataDir: join(root, 'data'),
      workspaceRoot: join(root, 'project'),
      pluginServiceTimings: TIMINGS,
    })
    cleanup.push(() => host.close())
    const owner = await host.enroll({ listener: 'unix', name: 'Mac', scopes: ['view', 'run', 'admin', 'secrets'] })
    const bundle = {
      manifest: {
        formatVersion: 1,
        id: PLUGIN,
        name: 'Local models',
        version: '1.0.0',
        description: '',
        settings: [{ key: 'greeting', title: 'Greeting', type: 'text', default: 'hello' }],
        services: [
          {
            id: 'gateway',
            title: 'Gateway',
            script: './lib/server.mjs',
            args: ['--port', '{port}', '--token-file', '{tokenFile}', '--greeting', '{setting:greeting}'],
            health: { path: '/healthz' },
            startupTimeoutMs: 5000,
            offers: [{ id: 'chat', name: 'Local chat', kind: 'openai-compatible', path: '/v1' }],
          },
        ],
      },
      files: [{ path: 'lib/server.mjs', content: await readFile(SERVER, 'utf8') }],
    } as unknown as PluginPackageBundle
    await apply(host, owner, await create(owner, bundle))
    // The fixture answers /v1/models only with its token: the models listed at wiring came with it.
    await expect.poll(async () => (await owned(owner))[0], { timeout: 15_000 }).toMatchObject({ models: ['fixture-model'] })
    const provider = (await owned(owner))[0]!
    const listed = await owner.json<{ models: string[] }>(`providers/${provider.id}/models`, { method: 'POST', body: {} })
    expect(listed.models).toEqual(['fixture-model'])
    expect(await readFile(join(host.dataDir, 'providers.json'), 'utf8')).not.toContain('lst1.')
  })

  it('discovers models once a running managed service unlocks after deferred authorization', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-plugin-wiring-deferred-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const host = await startTestHost({
      demo: false,
      dataDir: join(root, 'data'),
      workspaceRoot: join(root, 'project'),
      pluginServiceTimings: TIMINGS,
    })
    cleanup.push(() => host.close())
    const owner = await host.enroll({ listener: 'unix', name: 'Mac', scopes: ['view', 'run', 'admin', 'secrets'] })
    const deferredServer = [
      "import { readFileSync } from 'node:fs'",
      "import { createServer } from 'node:http'",
      'const arg = name => { const at = process.argv.indexOf(`--${name}`); return at >= 0 ? process.argv[at + 1] : undefined }',
      "const port = Number(arg('port'))",
      "const token = readFileSync(arg('token-file'), 'utf8').trim()",
      'let unlocked = false',
      "const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }",
      'createServer((req, res) => {',
      "  const path = new URL(req.url, 'http://127.0.0.1').pathname",
      "  if (path === '/healthz') return send(res, 200, { ok: true })",
      "  if (path === '/unlock' && req.method === 'POST') { unlocked = true; return send(res, 200, { ok: true }) }",
      "  if (req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { error: { message: 'bad token' } })",
      "  if (path === '/v1/models') {",
      "    if (!unlocked) return send(res, 401, { error: { message: 'login required' } })",
      "    return send(res, 200, { object: 'list', data: [{ id: 'deferred-a', context_window: 65536 }, { id: 'deferred-b', context_window: 512 }] })",
      '  }',
      "  send(res, 404, { error: { message: 'not found' } })",
      "}).listen(port, '127.0.0.1')",
    ].join('\n')
    const bundle = {
      manifest: {
        formatVersion: 1,
        id: PLUGIN,
        name: 'Deferred login models',
        version: '1.0.0',
        description: '',
        services: [
          {
            id: 'gateway',
            title: 'Gateway',
            script: './lib/server.mjs',
            args: ['--port', '{port}', '--token-file', '{tokenFile}'],
            health: { path: '/healthz' },
            startupTimeoutMs: 5000,
            offers: [{ id: 'chat', name: 'Deferred chat', kind: 'openai-compatible', path: '/v1' }],
          },
        ],
      },
      files: [{ path: 'lib/server.mjs', content: deferredServer }],
    } as unknown as PluginPackageBundle
    await apply(host, owner, await create(owner, bundle))
    const service = async () => (await owner.json<{ services: PluginServiceView[] }>(`plugins/${PLUGIN}/services`)).services[0]!
    await expect.poll(async () => (await service()).state, { timeout: 10_000 }).toBe('running')
    await expect.poll(async () => (await owned(owner)).length, { timeout: 10_000 }).toBe(1)
    // Before login completes, the managed service answers /healthz but /v1/models returns 401.
    expect((await owned(owner))[0]?.models).toEqual([])
    expect((await provides(owner)).models[0]).toMatchObject({ id: 'chat', state: 'stopped', models: 0 })

    // Simulate deferred browser login completing inside the running managed service without restarting it.
    const port = (await service()).port!
    const unlocked = await fetch(`http://127.0.0.1:${port}/unlock`, { method: 'POST' })
    expect(unlocked.status).toBe(200)

    // Reading /provides or /providers immediately discovers the newly unlocked models (after brief backoff or on demand).
    await expect
      .poll(async () => (await provides(owner)).models[0], { timeout: 12_000 })
      .toMatchObject({ id: 'chat', state: 'running', models: 2 })
    const discovered = (await owned(owner))[0]!
    expect(discovered.models).toEqual(['deferred-a', 'deferred-b'])
    expect(discovered.modelCapabilities).toEqual({ 'deferred-a': { contextTokens: 65_536 } })
  })
})
