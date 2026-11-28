// A plugin page reaching its own plugin: Host methods, options, status, a service restart and a login, through the
// via-gated page routes of a real Host (docs/APP-PAGES.md#插件自己的方法与选项).
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AppCapabilities,
  AppManifestEntry,
  AppPluginSettings,
  AppPluginStatus,
  PluginPackageBundle,
  PluginPackageDetail,
} from '@latch/protocol'
import { AppError } from '@latch/sdk'
import type { TestDevice } from '@latch/testkit'
import { appsSchema, capabilityLines, capabilitySummary, SUMMARY_SLOT, withinApproved } from '../src/app-capabilities.ts'
import { checkedPluginBundle } from '../src/plugin-package-bundle.ts'
import { pluginManifestSchema } from '../src/plugin-packages.ts'
import { startTestHost, type TestHost, type TestHostOptions } from './helpers/host.ts'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const step of cleanup.splice(0).reverse()) await step()
})

const PLUGIN = 'gateway-panel'
const APP = `${PLUGIN}/options`
const TOKEN = `lmg1.${'B'.repeat(43)}`
const METHODS = ['echo', 'admin.do', 'note', 'boom', 'slow', 'big', 'nojson', 'hold', 'missing']

interface Probe {
  runs: Record<string, number>
  aborted: number
  disposed: number
  holds: Array<() => void>
}
const probe = () => (globalThis as { __latchMethodProbe?: Probe }).__latchMethodProbe!

/** The plugin's Host module: what each method does is what the cases below need of it. */
const HOST_MODULE = `
const probe = () => globalThis.__latchMethodProbe
const count = name => { probe().runs[name] = (probe().runs[name] ?? 0) + 1 }
export default {
  activate(context) {
    context.registerMethod({ name: 'echo', access: 'view', local: false, run: (input, { local }) => { count('echo'); return { echo: input, local } } })
    context.registerMethod({ name: 'admin.do', run: () => { count('admin.do'); return { done: true } } })
    context.registerMethod({ name: 'note', access: 'run', local: false, run: () => { count('note'); return 'noted' } })
    context.registerMethod({ name: 'boom', access: 'view', local: false, run: () => { throw new Error('bad ${TOKEN} ' + 'x'.repeat(600)) } })
    context.registerMethod({
      name: 'slow', access: 'view', local: false, timeoutMs: 50,
      run: (_input, { signal }) => new Promise(resolve => signal.addEventListener('abort', () => { probe().aborted++; setTimeout(resolve, 20) })),
    })
    context.registerMethod({ name: 'big', access: 'view', local: false, run: () => 'x'.repeat(300 * 1024) })
    context.registerMethod({ name: 'nojson', access: 'view', local: false, run: () => ({ n: 1n }) })
    context.registerMethod({ name: 'hold', access: 'view', local: false, run: () => new Promise(resolve => probe().holds.push(() => resolve('held'))) })
    context.registerMethod({ name: 'secret.op', access: 'view', local: false, run: () => 'never' })
    context.onDispose(() => { probe().disposed++ })
  },
}
`
const SERVER = `
import { createServer } from 'node:http'
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
createServer((_req, res) => res.end('ok')).listen(port, '127.0.0.1')
`

function bundle(
  options: { capabilities?: AppCapabilities; version?: string; extra?: Partial<AppManifestEntry>; harnesses?: unknown[] } = {},
): PluginPackageBundle {
  const version = options.version ?? '1.0.0'
  return {
    manifest: {
      formatVersion: 2,
      id: PLUGIN,
      name: '网关面板',
      version,
      description: '',
      host: ['lib/host.mjs'],
      ...(options.harnesses ? { harnesses: options.harnesses } : {}),
      settings: [
        {
          key: 'mode',
          title: 'Mode',
          type: 'select',
          options: [
            { value: 'fast', label: 'Fast' },
            { value: 'slow', label: 'Slow' },
          ],
          default: 'fast',
        },
        { key: 'folder', title: 'Folder', type: 'path' },
        { key: 'token', title: 'Token', type: 'secret' },
      ],
      services: [
        {
          id: 'gateway',
          title: 'Gateway',
          script: './lib/server.mjs',
          args: ['--port', '{port}'],
          health: { path: '/' },
          startupTimeoutMs: 5000,
          login: { command: 'vendor-login', args: ['auth', 'login'] },
        },
      ],
      apps: [
        {
          id: 'options',
          title: '网关选项',
          entry: 'src/index.js',
          dataVersion: 1,
          placement: 'settings',
          capabilities: structuredClone(options.capabilities ?? { 'plugin.methods': METHODS, 'plugin.settings': 'write' }),
          ...options.extra,
        },
      ],
    },
    files: [
      { path: 'lib/host.mjs', content: HOST_MODULE },
      { path: 'lib/server.mjs', content: SERVER },
      { path: 'src/index.js', content: `export default function Page() { return null } // ${version}` },
    ],
  } as PluginPackageBundle
}

async function fixture(options: TestHostOptions = {}) {
  ;(globalThis as { __latchMethodProbe?: Probe }).__latchMethodProbe = { runs: {}, aborted: 0, disposed: 0, holds: [] }
  const bin = await mkdtemp(join(tmpdir(), 'latch-page-login-'))
  cleanup.push(() => rm(bin, { recursive: true, force: true }))
  const scripts: string[] = []
  const host = await startTestHost({
    tls: true,
    commandDirectories: () => [bin],
    loginTerminal: script => {
      scripts.push(script)
      return Promise.resolve()
    },
    ...options,
  })
  cleanup.push(() => host.close())
  const owner = await host.enroll({ listener: 'unix' })
  return { host, owner, bin, scripts }
}

async function install(host: TestHost, owner: TestDevice, next: PluginPackageBundle) {
  const existing = await owner.request(`plugin-packages/${PLUGIN}`)
  const draft =
    existing.status === 404
      ? (await owner.json<{ package: PluginPackageDetail }>('plugin-packages', { body: { requestId: randomUUID(), bundle: next } })).package
      : (
          await owner.json<{ package: PluginPackageDetail }>(`plugin-packages/${PLUGIN}`, {
            method: 'PUT',
            body: {
              requestId: randomUUID(),
              baseRevision: ((await existing.json()) as { package: PluginPackageDetail }).package.revision,
              bundle: next,
            },
          })
        ).package
  const before = confirmations(host)
  const response = await owner.confirmed(`plugin-packages/${PLUGIN}/apply`, { body: { requestId: randomUUID(), revision: draft.revision } })
  expect(response.status).toBe(200)
  const pkg = ((await response.json()) as { package: PluginPackageDetail }).package
  return { pkg, confirmed: confirmations(host) - before, via: { app: APP, revision: pkg.appliedRevision! } }
}
const confirmations = (host: TestHost) => host.presence.requests.filter(request => request.preview.action === 'plugin.package.apply').length

const page = `apps/${PLUGIN}/pages/options`
const call = (device: TestDevice, via: unknown, name: string, input: unknown = null) =>
  device.request(`${page}/methods/${name}`, { body: { via, input } })
const answer = async (response: Response) => [response.status, (await response.json()) as Record<string, unknown>] as const
const audits = async (host: TestHost) =>
  (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })

describe('a page calling its plugin’s Host methods', () => {
  it('runs a listed, registered method within the device’s scope, and records run and admin calls first', async () => {
    const { host, owner } = await fixture()
    const { via } = await install(host, owner, bundle())
    expect(await answer(await call(owner, via, 'echo', { a: [1, 'two'] }))).toEqual([
      200,
      { result: { echo: { a: [1, 'two'] }, local: true } },
    ])
    expect(await answer(await call(owner, via, 'admin.do'))).toEqual([200, { result: { done: true } }])
    const called = (await audits(host)).filter(entry => entry.action === 'plugin.method.called')
    // A view method is not on record; an admin one is, with IDs and the listener only.
    expect(called.map(entry => entry.detail)).toEqual([{ pluginId: PLUGIN, appId: 'options', method: 'admin.do', local: true }])
  })

  it('refuses in the order of the page, the method, the scope and the listener', async () => {
    const { host, owner } = await fixture()
    const { via } = await install(host, owner, bundle())
    expect(await answer(await call(owner, via, 'secret.op'))).toMatchObject([403, { error: 'app-capability-denied' }])
    expect(await answer(await call(owner, via, 'missing'))).toMatchObject([404, { error: 'plugin-method-not-found' }])
    expect(await answer(await call(owner, { ...via, revision: 'f'.repeat(64) }, 'echo'))).toMatchObject([
      409,
      { error: 'app-revision-stale' },
    ])
    const viewer = await host.enroll({ listener: 'unix', name: 'Viewer', scopes: ['view'] })
    expect((await call(viewer, via, 'echo')).status).toBe(200)
    expect(await answer(await call(viewer, via, 'admin.do'))).toMatchObject([403, { error: 'scope-required' }])
    const phone = await host.enroll({ listener: 'tls', name: 'Phone', scopes: ['view', 'run', 'admin'] })
    expect(await answer(await call(phone, via, 'admin.do'))).toMatchObject([403, { error: 'local-only' }])
    expect(await answer(await call(phone, via, 'echo', 1))).toEqual([200, { result: { echo: 1, local: false } }])
    expect(probe().runs['admin.do']).toBeUndefined()
    // A page without `plugin.methods` never reaches one.
    const { via: plain } = await install(host, owner, bundle({ version: '1.0.1', capabilities: { 'plugin.settings': 'read' } }))
    expect(await answer(await call(owner, plain, 'echo'))).toMatchObject([403, { error: 'app-capability-denied' }])
    // A disabled plugin answers nothing.
    const { via: again } = await install(host, owner, bundle({ version: '1.0.2' }))
    expect((await owner.request(`plugin-packages/${PLUGIN}/enabled`, { body: { requestId: randomUUID(), enabled: false } })).status).toBe(
      200,
    )
    expect(await answer(await call(owner, again, 'echo'))).toMatchObject([409, { error: 'app-disabled' }])
  })

  it('bounds the input and the result', async () => {
    const { host, owner } = await fixture()
    const { via } = await install(host, owner, bundle())
    expect(await answer(await call(owner, via, 'echo', 'y'.repeat(64 * 1024 + 10)))).toMatchObject([413, {}])
    expect(await answer(await call(owner, via, 'big'))).toMatchObject([502, { error: 'plugin-method-result-too-large' }])
    expect(await answer(await call(owner, via, 'nojson'))).toMatchObject([502, { error: 'plugin-method-result-invalid' }])
  })

  it('passes a thrown message through, masked and cut, and aborts a method that runs too long', async () => {
    const { host, owner } = await fixture()
    const { via } = await install(host, owner, bundle())
    const [status, body] = await answer(await call(owner, via, 'boom'))
    expect([status, body.error]).toEqual([422, 'plugin-method-failed'])
    expect(String(body.message)).not.toContain(TOKEN)
    expect(String(body.message).startsWith('bad ')).toBe(true)
    expect(String(body.message).length).toBeLessThanOrEqual(500)
    expect(await answer(await call(owner, via, 'slow'))).toMatchObject([504, { error: 'plugin-method-timeout' }])
    expect(probe().aborted).toBe(1)
  })

  it('limits run and admin calls per page and device, and calls running at once per plugin', async () => {
    const { host, owner } = await fixture()
    const { via } = await install(host, owner, bundle())
    for (let index = 0; index < 30; index++) expect((await call(owner, via, 'note')).status).toBe(200)
    expect(await answer(await call(owner, via, 'note'))).toMatchObject([429, { error: 'app-rate-limited' }])
    // View calls have their own budget.
    expect((await call(owner, via, 'echo')).status).toBe(200)
    const held = Array.from({ length: 8 }, () => call(owner, via, 'hold'))
    await expect.poll(() => probe().holds.length).toBe(8)
    expect(await answer(await call(owner, via, 'hold'))).toMatchObject([429, { error: 'plugin-method-busy' }])
    for (const release of probe().holds.splice(0)) release()
    for (const response of await Promise.all(held)) expect(response.status).toBe(200)
    expect((await call(owner, via, 'echo')).status).toBe(200)
  })

  it('does not run a run or admin method whose record cannot be written', async () => {
    const { host, owner } = await fixture()
    const { via } = await install(host, owner, bundle())
    const append = host.host.security.audit.append.bind(host.host.security.audit)
    vi.spyOn(host.host.security.audit, 'append').mockImplementation(event =>
      event.action === 'plugin.method.called' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
    )
    expect((await call(owner, via, 'note')).status).toBe(503)
    expect(probe().runs.note).toBeUndefined()
    expect((await call(owner, via, 'echo')).status).toBe(200)
  })

  it('keeps the generation a call runs in until it settles, while a settings save publishes the next one', async () => {
    const { host, owner } = await fixture()
    const { via } = await install(host, owner, bundle())
    const running = call(owner, via, 'hold')
    await expect.poll(() => probe().holds.length).toBe(1)
    const disposedBefore = probe().disposed
    const view = await owner.json<AppPluginSettings>(`${page}/settings?revision=${via.revision}`)
    const saved = await owner.request(`${page}/settings`, {
      method: 'PUT',
      body: { via, requestId: randomUUID(), baseRevision: view.revision, values: { mode: 'slow' } },
    })
    expect(saved.status).toBe(200)
    // The new generation answers now; the old one waits for its call.
    expect((await call(owner, via, 'echo')).status).toBe(200)
    expect(probe().disposed).toBe(disposedBefore)
    probe().holds.splice(0)[0]!()
    expect(await answer(await running)).toEqual([200, { result: 'held' }])
    await expect.poll(() => probe().disposed).toBe(disposedBefore + 1)
  })
})

describe('a page and its plugin’s options, status and logins', () => {
  it('reads the options without a secret’s value, and saves only ordinary ones', async () => {
    const { host, owner } = await fixture()
    const { via } = await install(host, owner, bundle())
    const view = await owner.json<AppPluginSettings>(`${page}/settings?revision=${via.revision}`)
    expect(view).toMatchObject({ values: {}, secrets: { token: { set: false } } })
    expect('pluginId' in view).toBe(false)
    const put = (values: Record<string, unknown>, baseRevision = view.revision) =>
      owner.request(`${page}/settings`, { method: 'PUT', body: { via, requestId: randomUUID(), baseRevision, values } })
    for (const values of [{ token: 'opaque-value-1234' }, { folder: '/tmp' }, { undeclared: 'x' }])
      expect(await answer(await put(values))).toMatchObject([400, { error: 'invalid-input' }])
    const [status, saved] = await answer(await put({ mode: 'slow' }))
    expect(status).toBe(200)
    expect(saved.values).toEqual({ mode: 'slow' })
    expect(await answer(await put({ mode: 'fast' }))).toMatchObject([409, { error: 'plugin-settings-changed' }])
    // A read-only page sees them and changes nothing.
    const { via: reader } = await install(host, owner, bundle({ version: '1.0.1', capabilities: { 'plugin.settings': 'read' } }))
    const current = await owner.json<AppPluginSettings>(`${page}/settings?revision=${reader.revision}`)
    const refused = await owner.request(`${page}/settings`, {
      method: 'PUT',
      body: { via: reader, requestId: randomUUID(), baseRevision: current.revision, values: { mode: 'fast' } },
    })
    expect(await answer(refused)).toMatchObject([403, { error: 'app-capability-denied' }])
    // The person's own route still needs 管理此 Host: a page never lowers it.
    const viewer = await host.enroll({ listener: 'unix', name: 'Viewer', scopes: ['view'] })
    expect((await viewer.request(`${page}/settings?revision=${reader.revision}`)).status).toBe(403)
  })

  it('says how its services and offers stand, with no port, path or command', async () => {
    const { host, owner } = await fixture({ pluginServiceTimings: { startPollMs: 25 } })
    const { via } = await install(host, owner, bundle())
    await expect
      .poll(async () => (await owner.json<AppPluginStatus>(`${page}/status?revision=${via.revision}`)).services[0]?.state, {
        timeout: 10_000,
      })
      .toBe('running')
    const status = await owner.json<AppPluginStatus>(`${page}/status?revision=${via.revision}`)
    expect(status).toEqual({
      services: [{ id: 'gateway', title: 'Gateway', state: 'running', restarts: 0 }],
      modelOffers: [],
      harnessOffers: [],
    })
    const text = JSON.stringify(status)
    for (const word of ['port', 'vendor-login', host.dataDir]) expect(text).not.toContain(word)
    // Restarting is this computer's.
    const phone = await host.enroll({ listener: 'tls', name: 'Phone', scopes: ['view', 'run', 'admin'] })
    const restart = (device: TestDevice) => device.request(`${page}/services/gateway/restart`, { body: { via, requestId: randomUUID() } })
    expect(await answer(await restart(phone))).toMatchObject([403, { error: 'local-only' }])
    expect((await restart(owner)).status).toBe(200)
  })

  it('reads the status within the page’s view budget, since each read probes the services', async () => {
    const { host, owner } = await fixture()
    const { via } = await install(host, owner, bundle())
    const status = () => owner.request(`${page}/status?revision=${via.revision}`)
    for (let index = 0; index < 120; index++) expect((await status()).status).toBe(200)
    expect(await answer(await status())).toMatchObject([429, { error: 'app-rate-limited' }])
  })

  it('opens a service’s login on this computer only, by the program found on PATH, as the person’s own terminal would', async () => {
    const { host, owner, bin, scripts } = await fixture()
    const { via } = await install(host, owner, bundle())
    const login = (device: TestDevice, target: Record<string, string>) => device.request(`${page}/login`, { body: { via, target } })
    expect(await answer(await login(owner, { service: 'gateway' }))).toMatchObject([409, { error: 'plugin-login-missing' }])
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'vendor-login'), '#!/bin/sh\nexit 0\n')
    await chmod(join(bin, 'vendor-login'), 0o755)
    const phone = await host.enroll({ listener: 'tls', name: 'Phone', scopes: ['view', 'run', 'admin'] })
    expect(await answer(await login(phone, { service: 'gateway' }))).toMatchObject([403, { error: 'local-only' }])
    expect(scripts).toEqual([])
    expect((await login(owner, { service: 'gateway' })).status).toBe(200)
    expect(scripts).toHaveLength(1)
    expect(scripts[0]).toContain(`'${join(bin, 'vendor-login')}' 'auth' 'login'`)
    // The person's own login, as in their own terminal: not one kept in the service's home.
    expect(scripts[0]).not.toContain('HOME=')
    const opened = (await audits(host)).filter(entry => entry.action === 'agent.login.opened')
    expect(opened.map(entry => entry.detail)).toEqual([{ agentId: `${PLUGIN}:gateway`, source: 'service' }])
    // No Harness was added from an offer of this plugin.
    expect(await answer(await login(owner, { harness: 'vendor' }))).toMatchObject([404, { error: 'plugin-login-not-found' }])
  })
})

describe('a page opening the login of a Harness added from its plugin’s offer', () => {
  it('runs the confirmed program with the offer’s login, and nothing once the definition no longer follows the offer', async () => {
    const offer = { id: 'vendor', name: 'Vendor Agent', command: 'vendor-acp', args: ['--acp'], login: { args: ['auth', 'login'] } }
    const root = await mkdtemp(join(tmpdir(), 'latch-page-offer-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const program = join(root, 'vendor-acp')
    await writeFile(program, '#!/bin/sh\nexit 0\n')
    await chmod(program, 0o755)
    const { host, owner, scripts } = await fixture({
      commandDirectories: () => [root],
      loginPrograms: name => (name === 'vendor-acp' ? program : undefined),
    })
    const { via } = await install(host, owner, bundle({ harnesses: [offer] }))
    const login = () => owner.request(`${page}/login`, { body: { via, target: { harness: 'vendor' } } })
    expect(await answer(await login())).toMatchObject([404, { error: 'plugin-login-not-found' }])
    const { agent } = await owner.confirmedJson<{ agent: { id: string } }>('agents', {
      method: 'POST',
      body: { name: offer.name, command: offer.command, args: offer.args, offer: { pluginId: PLUGIN, id: 'vendor' } },
    })
    const status = await owner.json<AppPluginStatus>(`${page}/status?revision=${via.revision}`)
    expect(status.harnessOffers).toEqual([{ id: 'vendor', name: 'Vendor Agent', found: true, added: true }])
    expect((await login()).status).toBe(200)
    expect(scripts.at(-1)).toContain(`'${program}' 'auth' 'login'`)
    expect((await audits(host)).filter(entry => entry.action === 'agent.login.opened').map(entry => entry.detail)).toEqual([
      { agentId: agent.id },
    ])
    // Another command unlinks the definition from the offer, and with it the page's way to its login.
    await owner.confirmedJson(`agents/${agent.id}`, { method: 'PUT', body: { args: ['--acp', '--verbose'] } })
    expect(await answer(await login())).toMatchObject([404, { error: 'plugin-login-not-found' }])
  })
})

describe('page capabilities for the plugin itself', () => {
  const entry = (capabilities: AppCapabilities, extra: Partial<AppManifestEntry> = {}): AppManifestEntry => ({
    id: 'options',
    title: '选项',
    entry: 'src/index.js',
    dataVersion: 1,
    capabilities,
    ...extra,
  })

  it.each([
    ['an http link', { links: ['http://docs.example.com'] }],
    ['a link with a port', { links: ['https://docs.example.com:8443'] }],
    ['a link with a path', { links: ['https://docs.example.com/x'] }],
    ['an uppercase link', { links: ['https://Docs.example.com'] }],
    ['a wildcard over a top-level domain', { links: ['https://*.com'] }],
    ['userinfo', { links: ['https://me@docs.example.com'] }],
    ['a method name with a capital first', { 'plugin.methods': ['Echo'] }],
    ['an empty method list', { 'plugin.methods': [] }],
    ['an unknown settings level', { 'plugin.settings': 'admin' }],
  ])('refuses %s', (_name, capabilities) => {
    expect(appsSchema.safeParse([entry(capabilities as AppCapabilities)]).success).toBe(false)
  })

  it('accepts exact and subdomain links, and one settings page per plugin', () => {
    expect(appsSchema.safeParse([entry({ links: ['https://docs.example.com', 'https://*.example.org'] })]).success).toBe(true)
    const two = [entry({}, { placement: 'settings' }), { ...entry({}, { placement: 'settings' }), id: 'other' }]
    expect(appsSchema.safeParse(two).success).toBe(false)
    expect(appsSchema.safeParse([two[0]!, { ...entry({}), id: 'other' }]).success).toBe(true)
  })

  it('counts a new method, read to write and a new link as wider; fewer as narrower', () => {
    const approved = {
      options: { 'plugin.methods': ['a', 'b'], 'plugin.settings': 'read', links: ['https://docs.example.com'] } as AppCapabilities,
    }
    expect(withinApproved({ options: { 'plugin.methods': ['a'] } }, approved)).toBe(true)
    expect(withinApproved({ options: { 'plugin.methods': ['a', 'c'] } }, approved)).toBe(false)
    expect(withinApproved({ options: { 'plugin.settings': 'read' } }, approved)).toBe(true)
    expect(withinApproved({ options: { 'plugin.settings': 'write' } }, approved)).toBe(false)
    expect(withinApproved({ options: { links: ['https://*.example.com'] } }, approved)).toBe(false)
    expect(withinApproved({ options: { 'plugin.settings': 'read' } }, { options: { 'plugin.settings': 'write' } })).toBe(true)
  })

  it('confirms a wider set once on this computer and a narrower one without asking', async () => {
    const { host, owner } = await fixture()
    expect(
      (await install(host, owner, bundle({ capabilities: { 'plugin.methods': ['echo'], 'plugin.settings': 'read' } }))).confirmed,
    ).toBe(1)
    // Same code, a new method: the pages' capabilities alone ask again.
    expect(
      (await install(host, owner, bundle({ capabilities: { 'plugin.methods': ['echo', 'note'], 'plugin.settings': 'read' } }))).confirmed,
    ).toBe(1)
    expect(
      (await install(host, owner, bundle({ capabilities: { 'plugin.methods': ['echo', 'note'], 'plugin.settings': 'write' } }))).confirmed,
    ).toBe(1)
    expect((await install(host, owner, bundle({ capabilities: { 'plugin.methods': ['echo'] } }))).confirmed).toBe(0)
    const sheet = host.presence.requests.filter(request => request.preview.action === 'plugin.package.apply').at(-1)!.preview
    expect(JSON.stringify(sheet.lines)).toContain('调用插件自己的方法')
  })

  it('lists a service’s login on the apply sheet, and lets the login enter the execution hash only when declared', async () => {
    const { host, owner } = await fixture()
    await install(host, owner, bundle())
    const sheet = host.presence.requests.find(request => request.preview.action === 'plugin.package.apply')!.preview
    expect(sheet.lines).toContainEqual({ label: '服务「Gateway」的登录命令', value: 'vendor-login auth login' })
    const without = structuredClone(bundle())
    delete without.manifest.services![0]!.login
    expect(checkedPluginBundle(bundle()).executionHash).not.toBe(checkedPluginBundle(without).executionHash)
    for (const login of [
      { command: '/usr/bin/vendor', args: [] },
      { command: 'vendor login', args: [] },
      { command: 'vendor', args: ['{port}'] },
      { command: 'vendor', args: Array.from({ length: 33 }, () => 'x') },
    ]) {
      const next = structuredClone(bundle())
      next.manifest.services![0]!.login = login
      expect(pluginManifestSchema.safeParse(next.manifest).success).toBe(false)
    }
  })

  it('keeps the sheet’s capability slot within its limit, and every summary without the new capabilities as it was', () => {
    const projects = (from: number) => Array.from({ length: 32 }, (_, index) => `p${from + index}`)
    const widest = [0, 32, 64, 96].map((from, index) =>
      entry(
        {
          'tasks.read': true,
          'tasks.start': { projects: projects(from) },
          'tasks.continue': true,
          'tasks.readOwn': true,
          storage: ['plugin'],
          'plugin.methods': ['a'],
          'plugin.settings': 'write',
          links: ['https://docs.example.com'],
        },
        { id: `p${index}` },
      ),
    )
    const graphemes = (text: string) => [...new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(text)].length
    expect(graphemes(capabilitySummary(widest, true))).toBeLessThanOrEqual(SUMMARY_SLOT)
    expect(capabilitySummary(widest, true)).toMatch(/^开始会话（128 个项目）、调用插件方法、.*等、接上保留的数据$/u)
    const names = ['tasks.read', 'tasks.continue', 'tasks.readOwn', 'storage', 'plugin.methods', 'plugin.settings', 'links'] as const
    for (let mask = 0; mask < 1 << names.length; mask++) {
      const caps: AppCapabilities = { 'tasks.start': { projects: 'any' } }
      names.forEach((name, bit) => {
        if (!(mask & (1 << bit))) return
        if (name === 'storage') caps.storage = ['plugin']
        else if (name === 'plugin.methods') caps['plugin.methods'] = ['a']
        else if (name === 'plugin.settings') caps['plugin.settings'] = 'read'
        else if (name === 'links') caps.links = ['https://docs.example.com']
        else caps[name] = true
      })
      expect(graphemes(capabilitySummary([entry(caps)], true))).toBeLessThanOrEqual(SUMMARY_SLOT)
      expect(capabilitySummary([entry(caps)], true).endsWith('接上保留的数据')).toBe(true)
    }
    // What the sheet said before these capabilities existed, it still says.
    expect(
      capabilitySummary(
        widest.map(app => ({
          ...app,
          capabilities: { ...app.capabilities, 'plugin.methods': undefined, 'plugin.settings': undefined, links: undefined },
        })),
        true,
      ),
    ).toBe('开始会话（128 个项目）、继续它的会话、读它的会话回复、查看会话列表、保存数据、接上保留的数据')
    expect(capabilityLines([entry({ 'plugin.methods': ['a', 'b'] }, { placement: 'settings' })], id => id)).toEqual([
      { label: '页面「选项」可以', value: '调用插件自己的方法（a、b）；显示在插件设置里' },
    ])
  })
})
