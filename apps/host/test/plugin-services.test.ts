import { randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type ConfirmationTicket,
  type ModelServiceOffersResponse,
  type PluginInfo,
  type PluginPackageBundle,
  type PluginPackageDetail,
  type PluginServiceLogs,
  type PluginServiceView,
  type PluginSettingsView,
  type ProviderSettings,
  type TaskDetail,
} from '@latch-code/protocol'
import { FAKE_CODEX_APP_SERVER, type TestDevice } from '@latch-code/testkit'
import { checkedPluginBundle } from '../src/plugin-package-bundle.ts'
import { loadPluginPackage, pluginManifestSchema } from '../src/plugin-packages.ts'
import { tokenFor, withServiceToken } from '../src/plugin-service-tokens.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const SERVER = fileURLToPath(new URL('./fixtures/plugin-service/lib/server.mjs', import.meta.url))
const SOURCE = await readFile(SERVER, 'utf8')
const HOST_MODULE = fileURLToPath(new URL('./fixtures/plugin-service/lib/host.mjs', import.meta.url))
// No credential shape of its own: masked only because the Host knows it as a plugin secret.
const SECRET = 'opaque-service-token-5821'
const PLUGIN = 'local-gateway'
const TIMINGS = {
  backoffMs: [50, 100, 150],
  portWaitsMs: [50, 100],
  startPollMs: 25,
  healthIntervalMs: 100,
  healthRequestMs: 500,
  killGraceMs: 2000,
}

function manifest(extra: Record<string, unknown> = {}) {
  return {
    formatVersion: 1,
    id: PLUGIN,
    name: 'Local gateway',
    version: '1.0.0',
    description: 'Runs a model service on this computer',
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
        env: { GATEWAY_MODE: 'fixture' },
        health: { path: '/healthz' },
        startupTimeoutMs: 5000,
        offers: [{ id: 'chat', name: 'Local chat', kind: 'openai-compatible', path: '/v1' }],
      },
    ],
    ...extra,
  }
}

async function temp(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  return root
}

async function writePackage(directory: string, extra: Record<string, unknown> = {}): Promise<string> {
  await mkdir(join(directory, 'lib'), { recursive: true })
  await writeFile(join(directory, 'latch-plugin.json'), JSON.stringify(manifest(extra)))
  await copyFile(SERVER, join(directory, 'lib', 'server.mjs'))
  await copyFile(HOST_MODULE, join(directory, 'lib', 'host.mjs'))
  return directory
}

const servicesOf = async (device: TestDevice, id = PLUGIN) =>
  (await device.json<{ services: PluginServiceView[] }>(`plugins/${id}/services`)).services
const gateway = async (device: TestDevice, id = PLUGIN) => (await servicesOf(device, id))[0]!
const settle = (device: TestDevice, match: Partial<PluginServiceView>, id = PLUGIN) =>
  expect.poll(() => gateway(device, id), { timeout: 10_000, interval: 50 }).toMatchObject(match)

async function save(device: TestDevice, values: Record<string, unknown>, id = PLUGIN): Promise<void> {
  const view = await device.json<PluginSettingsView>(`plugins/${id}/settings`)
  const response = await device.request(`plugins/${id}/settings`, {
    method: 'PUT',
    body: { requestId: randomUUID(), baseRevision: view.revision, values },
  })
  expect(response.status).toBe(200)
}

interface Info {
  pid: number
  child: number
  greeting: string
  cwd: string
  home: string
  mode: string
  tokenFile: string
  tokenFileMode: number
  env: string[]
  path: string
}
const info = async (port: number) => (await (await fetch(`http://127.0.0.1:${port}/info`)).json()) as Info
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const gone = (...pids: number[]) => expect.poll(() => pids.filter(alive), { timeout: 10_000 }).toEqual([])
const auditOf = async (host: TestHost) =>
  (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
const action = (id: string, serviceId: string, kind: 'restart' | 'port', requestId = randomUUID()) =>
  [`plugins/${id}/services/${serviceId}/${kind}`, { body: { requestId } }] as const

async function hostWith(dirs: { dataDir: string; workspaceRoot: string }, extra: Parameters<typeof startTestHost>[0] = {}) {
  const host = await startTestHost({ demo: false, pluginServiceTimings: TIMINGS, ...dirs, ...extra })
  cleanup.push(() => host.close())
  return host
}

describe('service declarations', () => {
  const valid = () => manifest()
  const service = (patch: Record<string, unknown>) => manifest({ services: [{ ...valid().services[0], ...patch }] })
  it.each([
    ['a script outside the package', service({ script: '../server.mjs' })],
    ['a script that is not .mjs', service({ script: './lib/server.js' })],
    ['an unknown placeholder', service({ args: ['{port}', '{secret:token}'] })],
    ['an unclosed placeholder', service({ args: ['{port'] })],
    ['a reserved variable', service({ env: { NODE_OPTIONS: '--require x' } })],
    ['a Host variable', service({ env: { LATCH_DATA_DIR: '/tmp' } })],
    ['PATH', service({ env: { PATH: '/tmp' } })],
    ['a secret used as a plain value', service({ env: { TOKEN: '{setting:token}' } })],
    ['a secret file of a plain setting', service({ args: ['{secretFile:greeting}'] })],
    ['an undeclared setting', service({ args: ['{setting:other}'] })],
    ['a health path without a slash', service({ health: { path: 'healthz' } })],
    ['too short a startup timeout', service({ startupTimeoutMs: 10 })],
    ['an unknown field', service({ command: 'node' })],
    ['a duplicate service', manifest({ services: [valid().services[0], valid().services[0]] })],
    [
      'nine services',
      manifest({ services: Array.from({ length: 9 }, (_, index) => ({ ...valid().services[0], id: `s${index}`, offers: [] })) }),
    ],
  ])('refuses %s', (_name, value) => {
    expect(pluginManifestSchema.safeParse(value).success).toBe(false)
  })

  it('takes a script only as a .mjs file of the package and counts it as executable content', () => {
    const files = [{ path: 'lib/server.mjs', content: SOURCE }]
    const checked = checkedPluginBundle({ manifest: valid(), files })
    // A package of only a service still needs its code confirmed.
    expect(checked.executionHash).toMatch(/^[a-f0-9]{64}$/u)
    expect(checked.bundle.manifest.services?.[0]?.script).toBe('lib/server.mjs')
    expect(() => checkedPluginBundle({ manifest: valid(), files: [] })).toThrow()
    expect(() => checkedPluginBundle({ manifest: service({ script: './lib/other.mjs' }), files })).toThrow()
    // The declaration is part of what is confirmed: other arguments, another hash.
    const other = checkedPluginBundle({ manifest: service({ args: ['--port', '{port}', '--token-file', '{secretFile:token}'] }), files })
    expect(other.executionHash).not.toBe(checked.executionHash)
    const plain = pluginManifestSchema.parse({ formatVersion: 1, id: 'p', name: 'P', version: '1.0.0', description: '' })
    expect('services' in plain).toBe(false)
  })
})

describe('a service of a --plugin package', () => {
  it('runs on a kept port in a private home, follows settings, stops with the plugin and the Host, and moves port only when asked', async () => {
    const root = await temp('latch-plugin-service-')
    const dirs = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(dirs.workspaceRoot, { recursive: true })
    const pkg = await writePackage(join(root, 'pkg'), { host: ['./lib/host.mjs'] })
    const lines: string[] = []
    const programs = join(root, 'programs')
    let host = await hostWith(dirs, {
      plugins: [await loadPluginPackage(pkg)],
      log: line => lines.push(line),
      commandDirectories: () => [programs],
    })
    let owner = await host.enroll({ listener: 'unix' })

    // The secret it reads is not set yet: nothing runs, and it says why.
    expect(await gateway(owner)).toMatchObject({ id: 'gateway', title: 'Gateway', state: 'failed', error: 'setting-missing' })
    const listed = (await owner.json<{ plugins: PluginInfo[] }>('plugins')).plugins.find(item => item.id === PLUGIN)
    expect(listed).toMatchObject({ services: true })
    expect(listed?.capabilities).toContain('service:gateway')

    await save(owner, { token: SECRET })
    await settle(owner, { state: 'running', restarts: 0 })
    const first = await gateway(owner)
    const port = first.port!
    expect(port).toBeGreaterThanOrEqual(1024)
    const running = await info(port)
    expect(running).toMatchObject({ greeting: 'hello', mode: 'fixture', tokenFileMode: 0o600 })
    // Its home is its own, private, and where it starts; nothing of the Host's environment comes along.
    expect(running.cwd).toBe(await realpath(running.home))
    expect(running.home.startsWith(join(dirs.dataDir, 'plugin-services', 'homes'))).toBe(true)
    expect((await stat(running.home)).mode & 0o777).toBe(0o700)
    expect(running.env.filter(name => /^(LATCH_|NODE_OPTIONS$|LMG_)/iu.test(name))).toEqual([])
    expect(running.env).toContain('GATEWAY_MODE')
    // It finds the programs the Host finds, as an MCP server does.
    expect(running.path.split(':')).toContain(programs)
    expect(running.tokenFile.startsWith(dirs.dataDir)).toBe(false)
    const ports = join(dirs.dataDir, 'plugin-services', 'ports.json')
    expect((await stat(ports)).mode & 0o777).toBe(0o600)
    expect(await readFile(ports, 'utf8')).toContain(String(port))

    // On record before it ran, without a secret anywhere.
    const audit = await auditOf(host)
    expect(audit.filter(entry => entry.action === 'plugin.service.started').at(-1)?.detail).toEqual({
      pluginId: PLUGIN,
      serviceId: 'gateway',
      port,
      restarts: 0,
    })
    expect(JSON.stringify(audit)).not.toContain(SECRET)

    // Its output is kept, masked, for devices that see everything; never in the Host's log.
    const logs = await owner.json<PluginServiceLogs>(`plugins/${PLUGIN}/services/gateway/logs`)
    expect(logs.lines.some(line => line.text === 'starting with token [redacted]' && line.stream === 'stdout')).toBe(true)
    expect(JSON.stringify(logs)).not.toContain(SECRET)
    expect(lines.join('\n')).not.toContain('starting with token')

    // Another device with 管理 sees the state, not the port; it cannot restart or move it, nor read the output.
    const remote = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'admin'], dataScope: 'work' })
    const seen = await gateway(remote)
    expect(seen.state).toBe('running')
    expect(seen).not.toHaveProperty('port')
    for (const kind of ['restart', 'port'] as const) expect((await remote.request(...action(PLUGIN, 'gateway', kind))).status).toBe(403)
    expect((await remote.request(`plugins/${PLUGIN}/services/gateway/logs`)).status).toBe(403)
    const viewer = await host.enroll({ listener: 'loopback-tcp', scopes: ['view'] })
    expect((await viewer.request(`plugins/${PLUGIN}/services`)).status).toBe(403)
    expect((await owner.request(`plugins/${PLUGIN}/services/other/logs`)).status).toBe(404)

    // Its offer is the running address, through the usual offer machinery.
    await expect
      .poll(async () => (await owner.json<ModelServiceOffersResponse>('model-service-offers')).offers.find(item => item.id === 'chat'))
      .toMatchObject({ pluginId: PLUGIN, state: 'running', baseURL: `http://127.0.0.1:${port}/v1`, kind: 'openai-compatible' })

    // New settings: the plugin is activated again and the service starts again with them, on the same port.
    await save(owner, { greeting: 'bonjour' })
    await expect.poll(async () => (await info(port).catch(() => undefined))?.greeting, { timeout: 10_000 }).toBe('bonjour')
    await gone(running.pid, running.child)
    await expect.poll(() => readFile(running.tokenFile).catch(() => 'gone')).toBe('gone')
    await settle(owner, { state: 'running', port })

    // New settings the plugin refuses to start with: the running generation and its service stay as they were.
    const second = await info(port)
    const view = await owner.json<PluginSettingsView>(`plugins/${PLUGIN}/settings`)
    const refused = await owner.request(`plugins/${PLUGIN}/settings`, {
      method: 'PUT',
      body: { requestId: randomUUID(), baseRevision: view.revision, values: { greeting: 'refuse' } },
    })
    expect(refused.status).toBe(502)
    expect(await gateway(owner)).toMatchObject({ state: 'running', port })
    expect((await info(port)).pid).toBe(second.pid)

    // Turned off: its process group goes, secret file and all; turned on: back on the same port.
    expect((await owner.request(`plugins/${PLUGIN}`, { method: 'POST', body: { enabled: false } })).status).toBe(200)
    await settle(owner, { state: 'stopped' })
    await gone(second.pid, second.child)
    await expect.poll(() => readFile(second.tokenFile).catch(() => 'gone')).toBe('gone')
    expect((await auditOf(host)).some(entry => entry.action === 'plugin.service.stopped')).toBe(true)
    expect((await owner.request(`plugins/${PLUGIN}`, { method: 'POST', body: { enabled: true } })).status).toBe(200)
    await settle(owner, { state: 'running', port })

    // A restart on this computer, retried with the same request ID, starts it once.
    const third = await info(port)
    const restart = action(PLUGIN, 'gateway', 'restart')
    expect((await owner.request(...restart)).status).toBe(200)
    expect((await owner.request(...restart)).status).toBe(200)
    await settle(owner, { state: 'running' })
    await gone(third.pid, third.child)
    const starts = (await readFile(join(running.home, 'starts.log'), 'utf8')).trim().split('\n')
    expect(starts).toHaveLength(4)

    // Reloaded as a developer does: the new generation's service on the same port, the old group gone.
    const reloaded = await info(port)
    await host.host.reloadPlugin(await loadPluginPackage(pkg))
    await expect.poll(async () => (await info(port).catch(() => undefined))?.pid, { timeout: 10_000 }).not.toBe(reloaded.pid)
    await settle(owner, { state: 'running', port })
    await gone(reloaded.pid, reloaded.child)

    // The Host closing leaves no process behind.
    const last = await info(port)
    await host.close()
    await gone(last.pid, last.child)

    // Started again, it asks for the same port; something else holds it now, so it says so and waits for the person.
    const blocker: Server = createServer()
    await new Promise<void>(resolve => blocker.listen(port, '127.0.0.1', resolve))
    cleanup.push(() => new Promise(resolve => blocker.close(resolve)))
    host = await hostWith(dirs, { plugins: [await loadPluginPackage(pkg)] })
    owner = await host.enroll({ listener: 'unix' })
    await settle(owner, { state: 'port-in-use', port })
    const moved = await owner.request(...action(PLUGIN, 'gateway', 'port'))
    expect(moved.status).toBe(200)
    await settle(owner, { state: 'running' })
    const next = (await gateway(owner)).port!
    expect(next).not.toBe(port)
    expect((await info(next)).greeting).toBe('bonjour')
    expect(await readFile(ports, 'utf8')).toContain(String(next))
    expect((await auditOf(host)).find(entry => entry.action === 'plugin.service.port-changed')?.detail).toEqual({
      pluginId: PLUGIN,
      serviceId: 'gateway',
      port: next,
    })
  })

  it('restarts a crashing service with backoff, then gives up; a manual restart counts again; no start without its record', async () => {
    const root = await temp('latch-plugin-service-crash-')
    const dirs = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(dirs.workspaceRoot, { recursive: true })
    const pkg = await writePackage(join(root, 'pkg'))
    const host = await hostWith(dirs, { plugins: [await loadPluginPackage(pkg)] })
    const owner = await host.enroll({ listener: 'unix' })
    await save(owner, { token: SECRET, greeting: 'crash' })
    await settle(owner, { state: 'failed', error: 'exited', restarts: 3 })
    const home = await homeOf(dirs.dataDir)
    const count = async () => (await readFile(join(home, 'starts.log'), 'utf8')).trim().split('\n').length
    expect(await count()).toBe(4)
    expect((await auditOf(host)).filter(entry => entry.action === 'plugin.service.failed').at(-1)?.detail).toEqual({
      pluginId: PLUGIN,
      serviceId: 'gateway',
      reason: 'exited',
      restarts: 3,
    })
    const restarted = await owner.json<{ services: PluginServiceView[] }>(...action(PLUGIN, 'gateway', 'restart'))
    expect(restarted.services[0]!.restarts).toBe(0)
    await settle(owner, { state: 'failed', error: 'exited', restarts: 3 })
    expect(await count()).toBe(8)

    // The record of a start cannot be written: it does not start.
    const audit = host.host.security.audit
    const append = audit.append.bind(audit)
    audit.append = async event => {
      if (event.action === 'plugin.service.started') throw new Error('audit write failed')
      return append(event)
    }
    try {
      await save(owner, { greeting: 'hello' })
      await settle(owner, { state: 'failed', error: 'audit' })
      expect(await count()).toBe(8)
    } finally {
      audit.append = append
    }
  })

  it('fails a service that never becomes healthy or stops answering its health checks', async () => {
    const root = await temp('latch-plugin-service-health-')
    const dirs = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(dirs.workspaceRoot, { recursive: true })
    const quick = { ...manifest().services[0], startupTimeoutMs: 1000 }
    const pkg = await writePackage(join(root, 'pkg'), { services: [quick] })
    // No automatic restart: the first failure is the last.
    const host = await hostWith(dirs, { plugins: [await loadPluginPackage(pkg)], pluginServiceTimings: { ...TIMINGS, backoffMs: [] } })
    const owner = await host.enroll({ listener: 'unix' })
    await save(owner, { token: SECRET, greeting: 'fade' })
    await settle(owner, { state: 'failed', error: 'health-failed', restarts: 0 })
    await save(owner, { greeting: 'hang' })
    await settle(owner, { state: 'failed', error: 'health-timeout', restarts: 0 })
    const pids = (await readFile(join(await homeOf(dirs.dataDir), 'starts.log'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => Number(line.split(' ')[0]))
    expect(pids).toHaveLength(2)
    await gone(...pids)
  })

  it('serves a gateway Harness through its offer with the key the person saved', async () => {
    const root = await temp('latch-plugin-service-gateway-')
    const bin = join(root, 'bin')
    await mkdir(bin)
    const command = join(bin, 'codex')
    await writeFile(
      command,
      `#!/bin/sh\nexport FAKE_ACP_LOG='${join(root, 'agent.jsonl')}' FAKE_CODEX_STATE='${join(root, 'threads.json')}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
    )
    await chmod(command, 0o755)
    const dirs = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'project') }
    await mkdir(dirs.workspaceRoot, { recursive: true })
    const pkg = await writePackage(join(root, 'pkg'))
    const host = await hostWith(dirs, {
      plugins: [await loadPluginPackage(pkg)],
      commandDirectories: () => [bin],
      loginPrograms: (name: string) => (name === 'codex' ? command : undefined),
      detectPreset: (preset: { id: string }) => (preset.id === 'codex' ? { found: true, path: command } : { found: false }),
    })
    const owner = await host.enroll({ listener: 'unix' })
    await save(owner, { token: SECRET })
    await settle(owner, { state: 'running' })
    const baseURL = `http://127.0.0.1:${(await gateway(owner)).port}/v1`
    await expect
      .poll(async () => (await owner.json<ModelServiceOffersResponse>('model-service-offers')).offers[0])
      .toMatchObject({ state: 'running', baseURL })
    const created = await owner.confirmed('providers', {
      method: 'POST',
      body: {
        name: 'Local chat',
        kind: 'openai-compatible',
        baseURL,
        apiKey: SECRET,
        models: ['fixture-model'],
        defaultModel: 'fixture-model',
        offer: { pluginId: PLUGIN, id: 'chat' },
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
    const session = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'codex', prompt: 'hello', requestId: randomUUID(), model: { providerId: provider.id, model: 'fixture-model' } },
    })
    const detail = () => owner.json<TaskDetail>(`tasks/${session.sessionId}`)
    await vi.waitFor(async () => expect((await detail()).summary.status).toBe('idle'), { timeout: 15_000 })
    expect((await detail()).messages.filter(message => message.role === 'assistant').map(message => message.text)).toEqual([
      'hello from the plugin service',
    ])
  })
})

/** The one service home in a data directory. */
async function homeOf(dataDir: string): Promise<string> {
  const homes = join(dataDir, 'plugin-services', 'homes')
  const [only] = await readdir(homes)
  return join(homes, only!)
}

describe('a service of an installed plugin', () => {
  it('asks for its code to be confirmed, runs once applied, and goes with its home and port when the plugin is deleted', async () => {
    const root = await temp('latch-plugin-service-asset-')
    const dirs = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(dirs.workspaceRoot, { recursive: true })
    const host = await hostWith(dirs)
    const owner = await host.enroll({ listener: 'unix' })
    const bundle = { manifest: manifest(), files: [{ path: 'lib/server.mjs', content: SOURCE }] } as unknown as PluginPackageBundle
    const draft = (await owner.json<{ package: PluginPackageDetail }>('plugin-packages', { body: { requestId: randomUUID(), bundle } }))
      .package
    const input = { requestId: randomUUID(), revision: draft.revision }
    const path = `plugin-packages/${draft.id}/apply`
    const first = await owner.request(path, { body: input })
    expect(first.status).toBe(403)
    const confirmation = ((await first.json()) as { confirmation: ConfirmationTicket }).confirmation
    await expect
      .poll(async () => (await owner.json<{ confirmation: ConfirmationTicket }>(`confirmations/${confirmation.id}`)).confirmation.status)
      .toBe('approved')
    await owner.json(path, { body: input, confirmation: confirmation.id })
    await settle(owner, { state: 'failed', error: 'setting-missing' })
    await save(owner, { token: SECRET })
    await settle(owner, { state: 'running' })
    const running = await info((await gateway(owner)).port!)
    expect(
      (
        await owner.request(`plugin-packages/${draft.id}`, {
          method: 'DELETE',
          body: { requestId: randomUUID(), baseRevision: draft.revision },
        })
      ).status,
    ).toBe(200)
    await gone(running.pid, running.child)
    await expect
      .poll(() =>
        stat(running.home).then(
          () => 'kept',
          () => 'gone',
        ),
      )
      .toBe('gone')
    const ports = JSON.parse(await readFile(join(dirs.dataDir, 'plugin-services', 'ports.json'), 'utf8')) as { services: unknown[] }
    expect(ports.services).toEqual([])
    expect((await owner.request(`plugins/${PLUGIN}/services`)).status).toBe(404)
  })
})

/** The fixture service reading its own token through `{tokenFile}`. */
const tokenService = (patch: Record<string, unknown> = {}) => ({
  ...manifest().services[0],
  args: ['--port', '{port}', '--token-file', '{tokenFile}', '--greeting', '{setting:greeting}'],
  offers: [{ id: 'chat', name: 'Local chat', kind: 'openai-compatible', path: '/v1', requiresKey: true }],
  ...patch,
})
const TOKEN = /^lst1\.[A-Za-z0-9_-]{43}$/u

/**
 * Every file under a directory, as text. The Host writes by temporary file and rename while the test reads, so a file
 * gone between listing and reading sends the walk round again, to read what it was renamed to.
 */
async function filesUnder(directory: string): Promise<string[]> {
  for (let attempt = 1; ; attempt++) {
    const entries = await readdir(directory, { withFileTypes: true, recursive: true })
    const texts = await Promise.all(
      entries
        .filter(entry => entry.isFile())
        .map(entry =>
          readFile(join(entry.parentPath, entry.name), 'utf8').catch((error: unknown) => {
            if (attempt < 5 && error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
            throw error
          }),
        ),
    )
    if (!texts.includes(undefined)) return texts.filter(text => text !== undefined)
  }
}

describe('a service with its own token', () => {
  it('takes {tokenFile} and waits only as declared', () => {
    const service = (patch: Record<string, unknown>) => manifest({ services: [tokenService(patch)] })
    expect(pluginManifestSchema.safeParse(service({})).success).toBe(true)
    expect(pluginManifestSchema.safeParse(service({ waits: { '3': 'setting', '255': 'login' } })).success).toBe(true)
    for (const waits of [
      { '0': 'login' },
      { '256': 'login' },
      { '03': 'login' },
      { x: 'login' },
      { '3': 'other' },
      Object.fromEntries(Array.from({ length: 9 }, (_, index) => [String(index + 1), 'login'])),
    ])
      expect(pluginManifestSchema.safeParse(service({ waits })).success).toBe(false)
    expect(pluginManifestSchema.safeParse(service({ args: ['{tokenFile:x}'] })).success).toBe(false)
    // Declared waits are part of what is confirmed.
    const files = [{ path: 'lib/server.mjs', content: SOURCE }]
    const plain = checkedPluginBundle({ manifest: service({}), files }).executionHash
    expect(checkedPluginBundle({ manifest: service({ waits: { '3': 'setting' } }), files }).executionHash).not.toBe(plain)
  })

  it('gets a new 0600 token at each start, sent for its offer in place of any key, only to its current port', async () => {
    const root = await temp('latch-plugin-service-token-')
    const bin = join(root, 'bin')
    await mkdir(bin)
    const command = join(bin, 'codex')
    await writeFile(
      command,
      `#!/bin/sh\nexport FAKE_ACP_LOG='${join(root, 'agent.jsonl')}' FAKE_CODEX_STATE='${join(root, 'threads.json')}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
    )
    await chmod(command, 0o755)
    const dirs = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'project') }
    await mkdir(dirs.workspaceRoot, { recursive: true })
    const pkg = await writePackage(join(root, 'pkg'), { services: [tokenService()] })
    const lines: string[] = []
    const host = await hostWith(dirs, {
      plugins: [await loadPluginPackage(pkg)],
      log: line => lines.push(line),
      commandDirectories: () => [bin],
      loginPrograms: (name: string) => (name === 'codex' ? command : undefined),
      detectPreset: (preset: { id: string }) => (preset.id === 'codex' ? { found: true, path: command } : { found: false }),
    })
    const owner = await host.enroll({ listener: 'unix' })
    // No secret to fill in: it starts at once.
    await settle(owner, { state: 'running' })
    const port = (await gateway(owner)).port!
    const first = await info(port)
    expect(first.tokenFileMode).toBe(0o600)
    expect(first.tokenFile.startsWith(dirs.dataDir)).toBe(false)
    const token = await readFile(first.tokenFile, 'utf8')
    expect(token).toMatch(TOKEN)
    const baseURL = `http://127.0.0.1:${port}/v1`
    // Its offer never asks for a key, whatever the declaration says.
    await expect
      .poll(async () => (await owner.json<ModelServiceOffersResponse>('model-service-offers')).offers[0])
      .toMatchObject({ state: 'running', baseURL, requiresKey: false })

    // Saved with a key of its own: the token goes instead, to listing, checks and both Harness paths alike.
    const created = await owner.confirmed('providers', {
      method: 'POST',
      body: {
        name: 'Local chat',
        kind: 'openai-compatible',
        baseURL,
        apiKey: SECRET,
        models: ['fixture-model'],
        defaultModel: 'fixture-model',
        offer: { pluginId: PLUGIN, id: 'chat' },
      },
    })
    expect(created.status).toBe(201)
    const provider = ((await created.json()) as { provider: ProviderSettings }).provider
    const listed = () => owner.request(`providers/${provider.id}/models`, { body: {} })
    expect(await (await listed()).json()).toMatchObject({ models: ['fixture-model'] })
    const checked = await owner.request('provider-checks', { body: { kind: 'openai-compatible', baseURL, providerId: provider.id } })
    expect(checked.status).toBe(200)

    const reply = async (harnessId: string) => {
      const session = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { harnessId, prompt: 'hello', requestId: randomUUID(), model: { providerId: provider.id, model: 'fixture-model' } },
      })
      const detail = () => owner.json<TaskDetail>(`tasks/${session.sessionId}`)
      await vi.waitFor(async () => expect((await detail()).summary.status).toBe('idle'), { timeout: 15_000 })
      return (await detail()).messages.filter(message => message.role === 'assistant').map(message => message.text)
    }
    expect(
      (
        await owner.confirmed('agents', {
          method: 'POST',
          body: { id: 'codex', name: 'Codex', presetId: 'codex', command: 'codex', args: [], env: {} },
        })
      ).status,
    ).toBe(201)
    expect(await reply('codex')).toEqual(['hello from the plugin service'])
    expect(await reply('standard')).toEqual(['hello from the plugin service'])

    // Started again: a new token, the old file gone, and every path sends the new one, the built-in Harness's connector too.
    expect((await owner.request(...action(PLUGIN, 'gateway', 'restart'))).status).toBe(200)
    await settle(owner, { state: 'running' })
    const second = await info(port)
    expect(second.pid).not.toBe(first.pid)
    const next = await readFile(second.tokenFile, 'utf8')
    expect(next).toMatch(TOKEN)
    expect(next).not.toBe(token)
    await expect.poll(() => readFile(first.tokenFile).catch(() => 'gone')).toBe('gone')
    expect(await (await listed()).json()).toMatchObject({ models: ['fixture-model'] })
    expect(await reply('standard')).toEqual(['hello from the plugin service'])
    expect(await reply('codex')).toEqual(['hello from the plugin service'])

    // Masked in its output, never in the Host's log, the audit or any file of the data directory (providers.json included).
    const logs = await owner.json<PluginServiceLogs>(`plugins/${PLUGIN}/services/gateway/logs`)
    expect(logs.lines.some(line => line.text === 'starting with token [redacted]')).toBe(true)
    for (const text of [JSON.stringify(logs), lines.join('\n'), ...(await filesUnder(dirs.dataDir))]) {
      expect(text.includes(token)).toBe(false)
      expect(text.includes(next)).toBe(false)
    }

    // Moved to another port: the saved address is not its address any more, so nothing goes to either port.
    expect((await owner.request(...action(PLUGIN, 'gateway', 'port'))).status).toBe(200)
    await settle(owner, { state: 'running' })
    expect((await gateway(owner)).port).not.toBe(port)
    expect((await listed()).status).toBe(409)

    // Stopped: its file goes with it.
    const last = await info((await gateway(owner)).port!)
    expect((await owner.request(`plugins/${PLUGIN}`, { method: 'POST', body: { enabled: false } })).status).toBe(200)
    await settle(owner, { state: 'stopped' })
    await expect.poll(() => readFile(last.tokenFile).catch(() => 'gone')).toBe('gone')
  })

  it('sends the token only for a record of that offer at its address', () => {
    const source = {
      offerToken: (pluginId: string, id: string) =>
        pluginId === 'p' && id === 'chat' ? { token: 'lst1.t', baseURL: 'http://127.0.0.1:4000/v1' } : undefined,
    }
    const record = { kind: 'anthropic', baseURL: 'http://127.0.0.1:4000/v1', offer: { pluginId: 'p', id: 'chat' } }
    expect(tokenFor(source, record)).toBe('lst1.t')
    expect(tokenFor(source, { ...record, baseURL: 'http://127.0.0.1:4001/v1' })).toBeUndefined()
    expect(tokenFor(source, { ...record, offer: { pluginId: 'p', id: 'other' } })).toBeUndefined()
    expect(tokenFor(source, { kind: 'anthropic', baseURL: record.baseURL })).toBeUndefined()
    const sent = new Headers(withServiceToken(source, record, { headers: { 'x-api-key': 'saved', authorization: 'Bearer saved' } }).headers)
    expect([sent.get('x-api-key'), sent.get('authorization'), sent.get('anthropic-version')]).toEqual(['lst1.t', null, expect.any(String)])
    const chat = new Headers(
      withServiceToken(source, { ...record, kind: 'openai-compatible' }, { headers: { authorization: 'Bearer saved' } }).headers,
    )
    expect(chat.get('authorization')).toBe('Bearer lst1.t')
    const untouched = { headers: { authorization: 'Bearer saved' } }
    expect(withServiceToken(source, { ...record, baseURL: 'http://127.0.0.1:4001/v1' }, untouched)).toBe(untouched)
  })
})

describe('a service that waits for the person', () => {
  it('waits on a declared exit code without restarts or backoff, and starts again when restarted or set again', async () => {
    const root = await temp('latch-plugin-service-waits-')
    const dirs = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(dirs.workspaceRoot, { recursive: true })
    const pkg = await writePackage(join(root, 'pkg'), { services: [tokenService({ waits: { '3': 'setting', '4': 'login' } })] })
    const host = await hostWith(dirs, { plugins: [await loadPluginPackage(pkg)] })
    const owner = await host.enroll({ listener: 'unix' })
    await settle(owner, { state: 'running' })
    const home = await homeOf(dirs.dataDir)
    const count = async () => (await readFile(join(home, 'starts.log'), 'utf8')).trim().split('\n').length

    await save(owner, { greeting: 'signin' })
    await settle(owner, { state: 'waiting-login', restarts: 0 })
    expect(await gateway(owner)).not.toHaveProperty('error')
    // Longer than every backoff wait: nothing tried again.
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(await count()).toBe(2)
    expect(await gateway(owner)).toMatchObject({ state: 'waiting-login', restarts: 0 })

    // 重启 starts it again, and it waits again.
    expect((await owner.request(...action(PLUGIN, 'gateway', 'restart'))).status).toBe(200)
    await expect.poll(count).toBe(3)
    await settle(owner, { state: 'waiting-login', restarts: 0 })

    // Saving settings starts a service that waits for one.
    await save(owner, { greeting: 'crash' })
    await settle(owner, { state: 'waiting-setting', restarts: 0 })
    expect(await count()).toBe(4)
    await save(owner, { greeting: 'hello' })
    await settle(owner, { state: 'running', restarts: 0 })
    expect(await count()).toBe(5)

    const audit = await auditOf(host)
    expect(audit.some(entry => entry.action === 'plugin.service.failed')).toBe(false)
    expect(audit.filter(entry => entry.action === 'plugin.service.stopped').length).toBeGreaterThanOrEqual(3)
  })
})
