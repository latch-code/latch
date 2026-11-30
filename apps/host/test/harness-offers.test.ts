// Harnesses a plugin offers (docs/PLUGIN-DEVELOPMENT.md#提供-harness): listed on this Mac, added with the existing
// confirmation, then an ordinary custom Harness. The offered program is a wrapper around the fake ACP agent.
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSettings, AppSnapshot, HarnessOffersResponse, TaskDetail } from '@latch-code/protocol'
import type { LatchPlugin } from '@latch-code/sdk'
import { harnessOfferSchema } from '@latch-code/core'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { loadPluginPackage, pluginManifestSchema } from '../src/plugin-packages.ts'
import { startTestHost, type TestHost, type TestHostOptions } from './helpers/host.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const step of cleanups.splice(0).reverse()) await step()
})

const OFFER = {
  id: 'vendor',
  name: 'Vendor Agent',
  description: 'The vendor CLI over ACP',
  command: 'vendor-acp',
  args: ['--acp'],
  login: { args: ['auth', 'login'] },
  install: 'Install vendor-acp first.',
  queue: { meta: 'example.queueStatus' },
}
const MISSING = { id: 'missing', name: 'Missing Agent', command: 'no-such-program-zz9', args: [], install: 'Not here.' }
const REF = { pluginId: 'vendor-tools', id: 'vendor' }

function offering(offers: unknown[] = [OFFER, MISSING]): LatchPlugin {
  return {
    id: 'vendor-tools',
    name: 'Vendor tools',
    version: '1.0.0',
    description: 'Offers the vendor CLI as a Harness',
    activate(context) {
      for (const offer of offers) context.registerHarnessOffer(offer as never)
    },
  }
}

async function fixture(options: TestHostOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'latch-harness-offers-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  await mkdir(bin)
  const program = join(bin, 'vendor-acp')
  await writeFile(
    program,
    `#!/bin/sh\nexport FAKE_ACP_STATE='${join(root, 'state.json')}'\nexec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"\n`,
  )
  await chmod(program, 0o755)
  const scripts: string[] = []
  const t = await startTestHost({
    demo: false,
    dataDir: join(root, 'data'),
    workspaceRoot: join(root, 'project'),
    plugins: [offering()],
    commandDirectories: () => [bin],
    loginPrograms: name => (name === 'vendor-acp' ? program : undefined),
    loginTerminal: script => {
      scripts.push(script)
      return Promise.resolve()
    },
    ...options,
  })
  cleanups.push(() => t.close())
  const owner = await t.enroll({ listener: 'unix', name: 'Mac', scopes: ['view', 'run', 'admin'] })
  return { t, owner, root, bin, program, scripts }
}

const body = (extra: Record<string, unknown> = {}) => ({
  name: OFFER.name,
  command: OFFER.command,
  args: OFFER.args,
  offer: REF,
  ...extra,
})
const errorOf = async (response: Response) => ((await response.json()) as { error: string }).error

describe('a Harness offer in latch-plugin.json', () => {
  const manifest = (harnesses: unknown) => ({
    formatVersion: 1,
    id: 'vendor-tools',
    name: 'Vendor tools',
    version: '1.0.0',
    description: '',
    ...(harnesses === undefined ? {} : { harnesses }),
  })

  it('accepts a program name with plain arguments, and refuses paths, placeholders, duplicates and too many', () => {
    expect(pluginManifestSchema.safeParse(manifest([OFFER])).success).toBe(true)
    // Without `harnesses` the manifest parses to what it did before.
    expect(pluginManifestSchema.parse(manifest(undefined))).not.toHaveProperty('harnesses')
    for (const bad of [
      [{ ...OFFER, command: '/usr/local/bin/vendor-acp' }],
      [{ ...OFFER, command: './vendor-acp' }],
      [{ ...OFFER, command: 'vendor acp' }],
      [{ ...OFFER, command: '-vendor' }],
      [{ ...OFFER, args: ['--port', '{port}'] }],
      [{ ...OFFER, login: { args: ['{setting:token}'] } }],
      [{ ...OFFER, args: ['x'.repeat(1025)] }],
      [{ ...OFFER, args: Array.from({ length: 33 }, () => 'a') }],
      [{ ...OFFER, name: '' }],
      [{ ...OFFER, description: 'x'.repeat(241) }],
      [{ ...OFFER, install: 'x'.repeat(241) }],
      [{ ...OFFER, env: { A: 'b' } }],
      [{ ...OFFER, queue: { meta: 'example.__proto__' } }],
      [{ ...OFFER, queue: { meta: 'a.b.c.d.e' } }],
      [{ ...OFFER, queue: { meta: 'example/queue' } }],
      [{ ...OFFER, queue: { meta: 'example.queueStatus', extra: true } }],
      [OFFER, { ...OFFER }],
      Array.from({ length: 9 }, (_, index) => ({ ...OFFER, id: `vendor-${index}` })),
    ]) {
      expect(pluginManifestSchema.safeParse(manifest(bad)).success, JSON.stringify(bad).slice(0, 80)).toBe(false)
      // The registry, which checks a registered offer again, refuses each one that is wrong by itself as well.
      if (bad.length === 1) expect(harnessOfferSchema.safeParse(bad[0]).success, JSON.stringify(bad).slice(0, 80)).toBe(false)
    }
    expect(harnessOfferSchema.safeParse(OFFER).success).toBe(true)
  })

  it('registers each declared offer when the package activates', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-harness-offer-package-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    await writeFile(join(directory, 'latch-plugin.json'), JSON.stringify(manifest([MISSING])))
    const { owner } = await fixture({ plugins: [await loadPluginPackage(directory)] })
    expect((await owner.json<HarnessOffersResponse>('harness-offers')).offers).toEqual([
      {
        pluginId: 'vendor-tools',
        pluginName: 'Vendor tools',
        id: 'missing',
        name: 'Missing Agent',
        command: 'no-such-program-zz9',
        args: [],
        found: false,
        install: 'Not here.',
      },
    ])
  })
})

describe('adding a Harness a plugin offers', () => {
  it('lists offers with what this Host finds of their commands', async () => {
    const { t, owner } = await fixture()
    const { login: _login, queue: _queue, ...listed } = OFFER
    expect((await owner.json<HarnessOffersResponse>('harness-offers')).offers).toEqual([
      { pluginId: 'vendor-tools', pluginName: 'Vendor tools', ...listed, found: true },
      { pluginId: 'vendor-tools', pluginName: 'Vendor tools', ...MISSING, found: false },
    ])
    const viewer = await t.enroll({ listener: 'unix', scopes: ['view', 'run'] })
    expect((await viewer.request('harness-offers')).status).toBe(403)
  })

  it('adds one only on this Mac, with the existing confirmation showing the command and login, once per offer', async () => {
    const { t, owner, program } = await fixture()
    const remote = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run', 'admin'] })
    expect((await remote.request('agents', { method: 'POST', body: body() })).status).toBe(403)
    const asked = t.presence.requests.length

    // What the offer does not say, or one that is not there, is refused before anything is asked.
    for (const refused of [
      body({ command: 'other-acp' }),
      body({ args: [] }),
      body({ args: ['--acp', '--yolo'] }),
      body({ offer: { pluginId: 'vendor-tools', id: 'other' } }),
      body({ offer: { pluginId: 'someone-else', id: 'vendor' } }),
    ]) {
      const response = await owner.request('agents', { method: 'POST', body: refused })
      expect(response.status).toBe(409)
      expect(await errorOf(response)).toBe('agent-offer-changed')
    }
    for (const refused of [body({ presetId: 'codex' }), body({ managedAccount: randomUUID() })]) {
      const response = await owner.request('agents', { method: 'POST', body: refused })
      expect(response.status).toBe(400)
      expect(await errorOf(response)).toBe('agent-offer-fields')
    }
    expect(t.presence.requests).toHaveLength(asked)

    const first = await owner.request('agents', { method: 'POST', body: body() })
    expect(await first.json()).toMatchObject({ error: 'stepup-required', confirmation: { action: 'harness.command.apply' } })
    const preview = t.presence.requests.at(-1)!.preview
    expect(preview.lines).toContainEqual({ label: '命令', value: program })
    expect(preview.lines).toContainEqual({ label: '参数', value: '--acp' })
    expect(preview.lines).toContainEqual({ label: '登录命令', value: `${program} auth login` })

    const saved = await owner.confirmedJson<{ agent: AgentSettings }>('agents', { method: 'POST', body: body() })
    expect(saved.agent).toMatchObject({ name: OFFER.name, command: 'vendor-acp', args: ['--acp'], offer: REF })
    const listed = (await owner.json<{ agents: AgentSettings[] }>('agents')).agents.find(agent => agent.id === saved.agent.id)
    expect(listed?.offer).toEqual({ ...REF, pluginName: 'Vendor tools' })
    const offers = (await owner.json<HarnessOffersResponse>('harness-offers')).offers
    expect(offers.find(offer => offer.id === 'vendor')?.agentId).toBe(saved.agent.id)
    const settings = JSON.parse(await readFile(join(t.dataDir, 'settings.json'), 'utf8')) as {
      agents: Array<{ id: string; offer?: unknown; login?: unknown; queue?: unknown; confirmedCommand?: string }>
    }
    expect(settings.agents.find(agent => agent.id === saved.agent.id)).toMatchObject({
      offer: REF,
      login: { args: ['auth', 'login'] },
      queue: { meta: 'example.queueStatus' },
      confirmedCommand: program,
    })

    const again = await owner.request('agents', { method: 'POST', body: body({ name: 'Second' }) })
    expect(again.status).toBe(409)
    expect(await errorOf(again)).toBe('agent-offer-added')
  })

  it('keeps the link the Host set: a client cannot set it, and another command drops it', async () => {
    const { t, owner } = await fixture()
    const { agent } = await owner.confirmedJson<{ agent: AgentSettings }>('agents', { method: 'POST', body: body() })
    for (const change of [{ offer: { pluginId: 'x', id: 'y' } }, { login: { args: ['steal'] } }, { queue: { meta: 'other.queue' } }]) {
      expect((await owner.request(`agents/${agent.id}`, { method: 'PUT', body: change })).status).toBe(400)
    }
    // A new name or switching it off keeps the link.
    const renamed = await owner.json<{ agent: AgentSettings }>(`agents/${agent.id}`, {
      method: 'PUT',
      body: { name: 'Renamed', enabled: false },
    })
    expect(renamed.agent.offer).toEqual(REF)
    const changed = await owner.confirmedJson<{ agent: AgentSettings }>(`agents/${agent.id}`, {
      method: 'PUT',
      body: { args: ['--acp', '--verbose'] },
    })
    expect(changed.agent).not.toHaveProperty('offer')
    // The login goes with the link: it was confirmed for the program the offer named.
    const stored = JSON.parse(await readFile(join(t.dataDir, 'settings.json'), 'utf8')) as { agents: Array<Record<string, unknown>> }
    const record = stored.agents.find(item => item.id === agent.id)
    expect(record).not.toHaveProperty('offer')
    expect(record).not.toHaveProperty('login')
    expect(record).not.toHaveProperty('queue')
    expect((await owner.request(`harnesses/${agent.id}/login-terminal`, { body: {} })).status).toBe(404)
    // Unlinked, the offer can be added again.
    const offers = (await owner.json<HarnessOffersResponse>('harness-offers')).offers
    expect(offers.find(offer => offer.id === 'vendor')).not.toHaveProperty('agentId')
  })

  it('runs a session with the added Harness, and opens the offer’s own login in the login terminal', async () => {
    const { t, owner, program, scripts } = await fixture()
    const { agent } = await owner.confirmedJson<{ agent: AgentSettings }>('agents', { method: 'POST', body: body() })
    const { sessionId } = await owner.confirmedJson<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'hello', requestId: randomUUID(), mode: 'agent', harnessId: agent.id },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, { timeout: 15_000 }).toBe('idle')
    expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.some(message => message.role === 'assistant')).toBe(true)

    const remote = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run', 'admin'] })
    expect((await remote.request(`harnesses/${agent.id}/login-terminal`, { body: {} })).status).toBe(403)
    expect(await (await owner.request(`harnesses/${agent.id}/login-terminal`, { body: {} })).json()).toEqual({ opened: true })
    expect(scripts).toHaveLength(1)
    expect(scripts[0]).toContain(`'${program}' 'auth' 'login'`)
    expect(scripts[0]).not.toContain('FAKE_ACP_STATE')
    // The page offers 登录 from what the catalog says.
    const harness = (await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(item => item.id === agent.id)
    expect(harness?.login?.command).toBe('vendor-acp auth login')
    const audit = (await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { action: string; detail: unknown })
    expect(audit.filter(entry => entry.action === 'agent.login.opened').map(entry => entry.detail)).toEqual([{ agentId: agent.id }])
  })

  it('offers no login in a Host that may not run the person’s programs, and leaves the definition when the plugin goes', async () => {
    const { owner, scripts } = await fixture({ loginPrograms: undefined })
    const { agent } = await owner.confirmedJson<{ agent: AgentSettings }>('agents', { method: 'POST', body: body() })
    expect((await owner.request(`harnesses/${agent.id}/login-terminal`, { body: {} })).status).toBe(404)
    expect(scripts).toEqual([])
    const harness = (await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(item => item.id === agent.id)
    expect(harness?.login?.command).toBeUndefined()
    expect((await owner.request('plugins/vendor-tools', { method: 'POST', body: { enabled: false } })).status).toBe(200)
    expect((await owner.json<HarnessOffersResponse>('harness-offers')).offers).toEqual([])
    // A disabled plugin's offer cannot be added.
    expect(await errorOf(await owner.request('agents', { method: 'POST', body: body({ name: 'Again' }) }))).toBe('agent-offer-changed')
    const agents = (await owner.json<{ agents: AgentSettings[] }>('agents')).agents
    expect(agents.find(item => item.id === agent.id)).toMatchObject({ command: 'vendor-acp', offer: REF })
  })
})
