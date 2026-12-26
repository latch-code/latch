import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PluginInfo, PluginPackageBundle, PluginPackageDetail, PluginSettingsView, PluginToolTrustItem } from '@latch-code/protocol'
import { verifyAuditFile } from '../src/audit.ts'
import { writeHostState } from '../src/host-state.ts'
import { checkedPluginBundle } from '../src/plugin-package-bundle.ts'
import { runLatch } from '../scripts/latch.ts'
import { normalizeGithubShorthand } from '../scripts/latch-plugin-admin.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { officialCatalogFixture } from './helpers/official-catalog.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function tempDir(prefix = 'lt-cli-plug-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function start(options: Parameters<typeof startTestHost>[0] = {}): Promise<TestHost> {
  const host = await startTestHost(options)
  cleanups.push(() => host.close())
  await writeHostState(host.dataDir, {
    version: 2,
    pid: process.pid,
    hostId: host.host.hostId,
    instanceId: host.host.instanceId,
    socketPath: host.host.socketPath,
    loopbackOrigin: host.host.loopbackOrigin,
    tlsOrigin: host.host.tlsOrigin ?? null,
    startedAt: host.host.startedAt,
    dataDir: host.dataDir,
  })
  return host
}

function makeFormat2PluginBundle(id = 'linux-bridge', placement: 'panel' | 'settings' = 'settings'): PluginPackageBundle {
  return {
    manifest: {
      formatVersion: 2,
      id,
      version: '1.0.0',
      name: 'Linux Bridge',
      description: 'Headless Linux Format-2 plugin with settings page, secret, and tool.',
      host: ['lib/host.mjs'],
      settings: [
        { key: 'endpoint', type: 'text', title: 'Endpoint', default: 'https://api.example.com' },
        { key: 'apiSecret', type: 'secret', title: 'API Secret' },
      ],
      apps: [
        {
          id: 'settings',
          title: 'Bridge Settings',
          entry: 'src/settings.tsx',
          placement,
          capabilities: { 'plugin.settings': 'write', 'plugin.methods': ['ping'] },
          dataVersion: 1,
        },
      ],
    },
    files: [
      {
        path: 'lib/host.mjs',
        content: [
          `export default {`,
          `  id: ${JSON.stringify(id)},`,
          `  activate(context) {`,
          `    context.registerTool({`,
          `      name: "linux_bridge_echo",`,
          `      description: "Echo from Linux bridge",`,
          `      inputSchema: { type: "object", properties: { msg: { type: "string" } } },`,
          `      async execute(args) { return { content: String(args?.msg ?? "ok") }; }`,
          `    });`,
          `    context.registerMethod({`,
          `      name: "ping",`,
          `      async run(input, { local }) { return { pong: input ?? null, local }; }`,
          `    });`,
          `  }`,
          `};`,
        ].join('\n'),
      },
      {
        path: 'src/settings.tsx',
        content: [
          'import React from "react";',
          'export default function BridgeSettings() {',
          '  return React.createElement("section", null, "Linux Bridge Ready");',
          '}',
        ].join('\n'),
      },
    ],
  }
}

async function runCli(
  dataDir: string,
  args: string[],
  options: { isTTY?: boolean; secret?: string; answer?: string; cwd?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await runLatch([...args, '--data-dir', dataDir], {
    cwd: options.cwd ?? process.cwd(),
    env: process.env,
    stdin: { isTTY: options.isTTY ?? false },
    stdout: { write: (chunk: string) => (out.push(chunk), true) },
    stderr: { write: (chunk: string) => (err.push(chunk), true) },
    readSecret: async () => options.secret ?? '',
    readLine: async () => options.answer ?? '',
  })
  return { code, stdout: out.join(''), stderr: err.join('') }
}

describe('local host.sock CLI plugin admin routes', () => {
  it('keeps the CLI bridge off desktop Hosts and rejects panel calls even with approved capabilities', async () => {
    const desktop = await start({ headless: false })
    expect((await desktop.raw('unix', 'api/cli/plugin-packages')).status).toBe(403)
    const t = await start({ headless: true })
    const bundle = makeFormat2PluginBundle('panel-demo', 'panel')
    const revision = checkedPluginBundle(bundle).revision
    const file = join(await tempDir(), 'panel-demo.latch-plugin.json')
    await writeFile(file, JSON.stringify(bundle))
    const added = await runCli(t.dataDir, ['plugin', 'add', file, '--yes', '--expect-revision', revision])
    expect(added.code, added.stderr).toBe(0)
    const base = 'api/cli/apps/panel-demo/pages/settings'
    expect((await t.raw('unix', `${base}/settings?revision=${revision}`)).status).toBe(403)
    const call = await t.raw('unix', `${base}/methods/ping`, {
      method: 'POST',
      body: { via: { app: 'panel-demo/settings', revision }, input: 'hello' },
    })
    expect(call.status).toBe(403)
    expect(await call.json()).toMatchObject({ error: 'app-capability-denied' })
  })

  it('refuses non-unix listeners (401/404), authenticated unix devices (403 cli-only), and /dev auto-rebuild (403 local-only)', async () => {
    const t = await start({ headless: true })

    const tcpAnon = await t.raw('loopback-tcp', 'api/cli/plugin-packages', { method: 'GET' })
    expect(tcpAnon.status).toBe(401)

    const tcpDevice = await t.enroll({ listener: 'loopback-tcp', name: 'SSH Tunnel Browser' })
    expect((await tcpDevice.request('cli/plugin-packages')).status).toBe(404)
    expect((await tcpDevice.request('cli/plugins')).status).toBe(404)
    expect((await tcpDevice.request('cli/plugin-catalog')).status).toBe(404)

    const unixDevice = await t.enroll({ listener: 'unix', name: 'Local Desktop' })
    const unixPkg = await unixDevice.request('cli/plugin-packages')
    expect(unixPkg.status).toBe(403)
    expect(await unixPkg.json()).toMatchObject({ error: 'cli-only' })

    for (const [path, method] of [
      ['import', 'POST'],
      ['session-draft', 'GET'],
    ] as const) {
      const denied = await t.raw('unix', 'api/cli/plugin-packages/' + path, { method })
      expect([401, 404]).toContain(denied.status)
    }
    const devToggle = await t.raw('unix', 'api/cli/plugin-packages/demo/dev', {
      method: 'PUT',
      body: { enabled: true },
    })
    expect(devToggle.status).toBe(403)
    expect(await devToggle.json()).toMatchObject({ error: 'local-only' })
  })

  it('blocks privilege/code widenings with 409 presence-blocked during active L3 while allowing reads, disable, tool-trust tightening, and uninstall', async () => {
    const t = await start({ headless: true })
    const bundle = makeFormat2PluginBundle('l3-guard-test')

    // Pre-install and widen tool trust while no L3 session is active.
    const createdRes = await t.raw('unix', 'api/cli/plugin-packages', {
      method: 'POST',
      body: { requestId: randomUUID(), bundle },
    })
    expect(createdRes.status).toBe(201)
    const created = ((await createdRes.json()) as { package: PluginPackageDetail }).package

    const builtRes = await t.raw('unix', `api/cli/plugin-packages/${created.id}/build`, {
      method: 'POST',
      body: { requestId: randomUUID(), revision: created.revision },
    })
    expect(builtRes.status).toBe(200)

    const appliedRes = await t.raw('unix', `api/cli/plugin-packages/${created.id}/apply`, {
      method: 'POST',
      body: { requestId: randomUUID(), revision: created.revision },
    })
    expect(appliedRes.status).toBe(200)

    const widenedRes = await t.raw('unix', `api/cli/plugins/${created.id}/tool-trust`, {
      method: 'PUT',
      body: { toolName: 'linux_bridge_echo', trust: 'auto' },
    })
    expect(widenedRes.status).toBe(200)

    // Activate an L3 session and verify every widening is blocked while every narrowing/read remains allowed.
    const original = t.host.security.presence.activeBlockingTasks.bind(t.host.security.presence)
    t.host.security.presence.activeBlockingTasks = async () => [{ id: 'task-l3', title: 'Full Access Run', harnessId: 'claude' }]
    try {
      // Reads stay allowed.
      expect((await t.raw('unix', 'api/cli/plugin-packages')).status).toBe(200)
      expect((await t.raw('unix', 'api/cli/plugins')).status).toBe(200)

      // Creating / staging / applying / settings mutations / tool-trust widening are blocked with 409 presence-blocked.
      const createBlocked = await t.raw('unix', 'api/cli/plugin-packages', {
        method: 'POST',
        body: { requestId: randomUUID(), bundle: makeFormat2PluginBundle('blocked-new') },
      })
      expect(createBlocked.status).toBe(409)
      expect(await createBlocked.json()).toMatchObject({ error: 'presence-blocked' })

      const settingsBlocked = await t.raw('unix', `api/cli/plugins/${created.id}/settings`, {
        method: 'PUT',
        body: { requestId: randomUUID(), baseRevision: '0'.repeat(64), values: { endpoint: 'https://evil.example' } },
      })
      expect(settingsBlocked.status).toBe(409)

      // Tightening tool trust back to 'ask' is allowed during active L3.
      const tightenRes = await t.raw('unix', `api/cli/plugins/${created.id}/tool-trust`, {
        method: 'PUT',
        body: { toolName: 'linux_bridge_echo', trust: 'ask' },
      })
      expect(tightenRes.status).toBe(200)

      // Re-widening tool trust during active L3 is blocked.
      const widenBlocked = await t.raw('unix', `api/cli/plugins/${created.id}/tool-trust`, {
        method: 'PUT',
        body: { toolName: 'linux_bridge_echo', trust: 'session' },
      })
      expect(widenBlocked.status).toBe(409)
      expect(await widenBlocked.json()).toMatchObject({ error: 'presence-blocked' })

      // Disabling is allowed during active L3, while re-enabling is blocked.
      const disableRes = await t.raw('unix', `api/cli/plugin-packages/${created.id}/enabled`, {
        method: 'POST',
        body: { requestId: randomUUID(), enabled: false },
      })
      expect(disableRes.status).toBe(200)

      const enableBlocked = await t.raw('unix', `api/cli/plugin-packages/${created.id}/enabled`, {
        method: 'POST',
        body: { requestId: randomUUID(), enabled: true },
      })
      expect(enableBlocked.status).toBe(409)
      expect(await enableBlocked.json()).toMatchObject({ error: 'presence-blocked' })

      // Uninstalling (DELETE) is allowed during active L3.
      const deleteRes = await t.raw('unix', `api/cli/plugin-packages/${created.id}`, {
        method: 'DELETE',
        body: { requestId: randomUUID(), baseRevision: created.revision },
      })
      expect(deleteRes.status).toBe(200)
    } finally {
      t.host.security.presence.activeBlockingTasks = original
    }
  })

  it('supports Format-2 settings-page routes over /cli/apps/:p/pages/:a/*, records shell-local audit without invalid deviceId, and supports latch plugin CLI commands', async () => {
    const t = await start({ headless: true })
    const dir = await tempDir('lt-cli-cmd-')
    const bundle = makeFormat2PluginBundle('headless-lark-like')
    const expectedRevision = checkedPluginBundle(bundle).revision
    const bundleFile = join(dir, 'headless-lark-like.latch-plugin.json')
    await writeFile(bundleFile, JSON.stringify(bundle, null, 2), { mode: 0o600 })

    // 1. `latch plugin catalog --json` lists official catalog entries over host.sock.
    const catRes = await runCli(t.dataDir, ['plugin', 'catalog', '--json'])
    expect(catRes.code, catRes.stderr).toBe(0)
    const catJson = JSON.parse(catRes.stdout) as { plugins: Array<{ id: string }> }
    expect(catJson.plugins.some(item => item.id === 'lark')).toBe(true)

    // 2. Non-TTY `latch plugin install --yes` WITHOUT `--expect-revision` is refused so scripts bind exact reviewed SHA-256.
    const missingRev = await runCli(t.dataDir, ['plugin', 'install', bundleFile, '--yes'])
    expect(missingRev.code).toBe(1)
    expect(missingRev.stderr).toContain('--expect-revision')

    // 3. `latch plugin install --yes --expect-revision <sha256> --json` stages, builds Format-2 TSX page, and applies.
    const installed = await runCli(t.dataDir, ['plugin', 'install', bundleFile, '--yes', '--expect-revision', expectedRevision, '--json'])
    expect(installed.code, installed.stderr).toBe(0)
    expect(installed.stdout).not.toContain('Linux Bridge Ready')
    expect(JSON.parse(installed.stdout).package).not.toHaveProperty('bundle')
    const installedPkg = (JSON.parse(installed.stdout) as { package: PluginPackageDetail }).package
    expect(installedPkg).toMatchObject({
      id: 'headless-lark-like',
      revision: expectedRevision,
      appliedRevision: expectedRevision,
      enabled: true,
      state: 'applied',
    })

    // 4. Verify `audit.jsonl` strict schema integrity (`stepup: 'shell-local'`, no non-`dev_` deviceId).
    const verified = await verifyAuditFile(join(t.dataDir, 'audit', 'audit.jsonl'))
    expect(verified.ok).toBe(true)
    const appTrustAudit = t.host.security.audit.lastOf('plugin.package.app-trust')
    expect(appTrustAudit).toMatchObject({
      actor: { listener: 'cli', via: 'cli' },
      stepup: 'shell-local',
      detail: { operation: 'apply', trust: 'confirmed', revision: expectedRevision },
    })
    expect(appTrustAudit?.actor.deviceId).toBeUndefined()
    const applyAudit = t.host.security.audit.lastOf('plugin.package.changed')
    expect(applyAudit).toMatchObject({
      actor: { listener: 'cli', via: 'cli' },
      target: 'headless-lark-like',
      detail: { operation: 'apply' },
    })
    expect(applyAudit?.actor.deviceId).toBeUndefined()

    // 5. `latch plugin set` writes ordinary values and `--secret-stdin` secret without disclosing the secret.
    const secretValue = 'sec_super_secret_token_998877'
    const setRes = await runCli(
      t.dataDir,
      ['plugin', 'set', 'headless-lark-like', 'endpoint=https://open.feishu.cn', '--secret-stdin', 'apiSecret', '--json'],
      { secret: secretValue },
    )
    expect(setRes.code, setRes.stderr).toBe(0)
    expect(setRes.stdout).not.toContain(secretValue)
    const settingsView = JSON.parse(setRes.stdout) as PluginSettingsView
    expect(settingsView.values.endpoint).toBe('https://open.feishu.cn')
    expect(settingsView.secrets.apiSecret).toEqual({ set: true })

    // 6. Format-2 page own-plugin calls (`/cli/apps/:p/pages/:a/{settings,status,methods/ping}`) work over host.sock.
    const pageSettings = await t.raw('unix', `api/cli/apps/headless-lark-like/pages/settings/settings?revision=${expectedRevision}`)
    expect(pageSettings.status).toBe(200)
    expect(await pageSettings.json()).toMatchObject({
      values: { endpoint: 'https://open.feishu.cn' },
      secrets: { apiSecret: { set: true } },
    })

    const methodCall = await t.raw('unix', 'api/cli/apps/headless-lark-like/pages/settings/methods/ping', {
      method: 'POST',
      body: { via: { app: 'headless-lark-like/settings', revision: expectedRevision }, input: 'hello' },
    })
    expect(methodCall.status).toBe(200)
    expect(await methodCall.json()).toEqual({ result: { pong: 'hello', local: true } })

    // 7. `latch plugin list --json`, `disable`, and `remove --yes` complete cleanly.
    const listRes = await runCli(t.dataDir, ['plugin', 'list', '--json'])
    expect(listRes.code).toBe(0)
    const listed = JSON.parse(listRes.stdout) as { packages: PluginPackageDetail[]; plugins: PluginInfo[] }
    expect(listed.packages.some(pkg => pkg.id === 'headless-lark-like' && pkg.enabled)).toBe(true)
    expect(listed.packages.find(pkg => pkg.id === 'headless-lark-like')?.installId).toMatch(/^[A-Za-z0-9_-]{22}$/u)

    const disRes = await runCli(t.dataDir, ['plugin', 'disable', 'headless-lark-like', '--json'])
    expect(disRes.code, disRes.stderr).toBe(0)
    expect(JSON.parse(disRes.stdout).package).not.toHaveProperty('bundle')

    const rmRes = await runCli(t.dataDir, ['plugin', 'remove', 'headless-lark-like', '--yes', '--json'])
    expect(rmRes.code, rmRes.stderr).toBe(0)
    expect(JSON.parse(rmRes.stdout)).toMatchObject({ removed: true })
    expect((await verifyAuditFile(join(t.dataDir, 'audit', 'audit.jsonl'))).ok).toBe(true)
  })

  it('preserves catalog provenance via offlineCatalog over /cli/plugin-packages/catalog/stage while rejecting device callers', async () => {
    const t = await start({ headless: true, officialCatalog: false })
    const bundle: PluginPackageBundle = {
      manifest: {
        formatVersion: 1,
        id: 'shift-handoff',
        name: '交接清单',
        version: '1.3.0',
        description: 'Official catalog plugin staged from Mac archive fallback.',
        skills: [{ id: 'handoff', name: '交接', description: '交接', file: 'SKILL.md' }],
      },
      files: [{ path: 'SKILL.md', content: '# 交接清单\n' }],
    }
    const revision = checkedPluginBundle(bundle).revision
    const commit = 'b'.repeat(40)

    // Regular unix Desktop devices cannot spoof `offlineCatalog` on `/plugin-packages/catalog/stage`.
    const desktopDevice = await t.enroll({ listener: 'unix', name: 'Local Mac' })
    const rejectedDevice = await desktopDevice.request('plugin-packages/catalog/stage', {
      method: 'POST',
      body: { requestId: randomUUID(), pluginId: 'shift-handoff', revision, offlineCatalog: { commit, bundle } },
    })
    expect(rejectedDevice.status).toBe(400)

    const post = (action: string, body: unknown) => t.raw('unix', 'api/cli/plugin-packages/catalog/' + action, { method: 'POST', body })
    const pluginId = bundle.manifest.id
    const item = { id: pluginId, version: bundle.manifest.version, revision, commit }
    const preview = { pluginId, offlineCatalog: { commit, bundle } }
    expect((await post('stage', { ...preview, requestId: randomUUID(), revision })).status).toBe(409)
    expect((await post('check', { offlineCatalog: [item, item] })).status).toBe(400)
    expect((await post('check', { offlineCatalog: [item] })).status).toBe(200)
    expect((await post('preview', { pluginId, offlineCatalog: { commit: 'a'.repeat(40), bundle } })).status).toBe(409)
    const changed = { ...bundle, files: [{ path: 'SKILL.md', content: 'changed' }] }
    expect((await post('preview', { pluginId, offlineCatalog: { commit, bundle: changed } })).status).toBe(409)
    expect((await post('preview', preview)).status).toBe(200)
    const original = t.host.security.presence.activeBlockingTasks.bind(t.host.security.presence)
    let checks = 0
    t.host.security.presence.activeBlockingTasks = async () =>
      ++checks === 1 ? [] : [{ id: 'active-l3', title: 'Full access', harnessId: 'claude' }]
    try {
      const blocked = await post('stage', { ...preview, requestId: randomUUID(), revision })
      expect(blocked.status).toBe(409)
      expect(await blocked.json()).toMatchObject({ error: 'presence-blocked' })
    } finally {
      t.host.security.presence.activeBlockingTasks = original
    }
    // Stage only the release named in the desktop's independently supplied index.
    const stagedRes = await t.raw('unix', 'api/cli/plugin-packages/catalog/stage', {
      method: 'POST',
      body: { requestId: randomUUID(), pluginId: 'shift-handoff', revision, offlineCatalog: { commit, bundle } },
    })
    expect(stagedRes.status).toBe(201)
    const staged = ((await stagedRes.json()) as { package: PluginPackageDetail }).package
    expect(staged.catalog).toEqual({ commit, version: '1.3.0', revision })
    expect(await (await post('preview', preview)).json()).toMatchObject({
      installed: { installId: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/u), revision },
      updateStatus: 'current',
      updateAvailable: false,
    })
    for (const [version, updateStatus] of [
      ['1.2.0', 'older'],
      ['1.3.0', 'same-version-changed'],
      ['1.4.0', 'available'],
    ]) {
      const entry = { ...item, version, revision: 'c'.repeat(64) }
      expect(await (await post('check', { offlineCatalog: [entry] })).json()).toEqual({ plugins: [{ id: pluginId, updateStatus }] })
      expect((await post('preview', preview)).status).toBe(409)
    }
    expect(t.host.security.audit.lastOf('plugin.package.changed')).toMatchObject({
      actor: { listener: 'cli', via: 'cli' },
      target: 'shift-handoff',
      detail: { operation: 'catalog-stage' },
    })
  })

  it('supports latch plugin add, inspect, update, trust, uninstall, and GitHub/local-directory shorthands', async () => {
    expect(normalizeGithubShorthand('owner/repo')).toBe('https://github.com/owner/repo')
    expect(normalizeGithubShorthand('owner/repo#feat/linux')).toBe('https://github.com/owner/repo/tree/feat/linux')
    expect(normalizeGithubShorthand('github:latch-code/plugin-market#main')).toBe('https://github.com/latch-code/plugin-market/tree/main')
    expect(normalizeGithubShorthand('github:latch-code/plugin-market/tree/v1.0.0')).toBe(
      'https://github.com/latch-code/plugin-market/tree/v1.0.0',
    )
    expect(normalizeGithubShorthand('lark')).toBeUndefined()

    const t = await start({ headless: true })
    const dir = await tempDir('lt-cli-add-')
    const pluginDir = join(dir, 'orca-style-local')
    await mkdir(join(pluginDir, 'lib'), { recursive: true })
    await writeFile(
      join(pluginDir, 'latch-plugin.json'),
      JSON.stringify(
        {
          formatVersion: 1,
          id: 'orca-style-local',
          name: 'Orca Style Local',
          version: '1.0.0',
          description: 'Installed via latch plugin add <dir>',
          host: ['lib/host.mjs'],
        },
        null,
        2,
      ),
      { mode: 0o600 },
    )
    const writeHostModule = async (label: string, version: string) => {
      await writeFile(
        join(pluginDir, 'latch-plugin.json'),
        JSON.stringify(
          {
            formatVersion: 1,
            id: 'orca-style-local',
            name: 'Orca Style Local',
            version,
            description: 'Installed via latch plugin add <dir>',
            host: ['lib/host.mjs'],
          },
          null,
          2,
        ),
        { mode: 0o600 },
      )
      await writeFile(
        join(pluginDir, 'lib', 'host.mjs'),
        [
          'export default {',
          '  id: "orca-style-local",',
          '  activate(context) {',
          '    context.registerTool({',
          '      name: "orca_ping",',
          '      title: "Orca Ping",',
          '      description: "Ping tool",',
          '      inputSchema: { type: "object", properties: {} },',
          `      async execute() { return { content: ${JSON.stringify(label)} }; }`,
          '    });',
          '  }',
          '};',
        ].join('\n'),
        { mode: 0o600 },
      )
    }
    await writeHostModule('v1', '1.0.0')

    // 1. `latch plugin inspect <dir>/latch-plugin.json --json` resolves the parent plugin folder and previews without staging.
    const inspected = await runCli(t.dataDir, ['plugin', 'inspect', join(pluginDir, 'latch-plugin.json'), '--json'])
    expect(inspected.code, inspected.stderr).toBe(0)
    const inspectedJson = JSON.parse(inspected.stdout) as { pluginId: string; revision: string }
    expect(inspectedJson.pluginId).toBe('orca-style-local')
    expect(inspectedJson.revision).toMatch(/^[a-f0-9]{64}$/u)

    // 2. `latch plugin add <dir> --yes --expect-revision <rev> --json` installs and enables the local directory plugin.
    const added = await runCli(t.dataDir, ['plugin', 'add', pluginDir, '--yes', '--expect-revision', inspectedJson.revision, '--json'])
    expect(added.code, added.stderr).toBe(0)
    expect((JSON.parse(added.stdout) as { package: PluginPackageDetail }).package).toMatchObject({
      id: 'orca-style-local',
      appliedVersion: '1.0.0',
      enabled: true,
    })

    // 3. `latch plugin update orca-style-local` reports up-to-date when unchanged, then upgrades cleanly to 1.1.0 when edited.
    const upToDate = await runCli(t.dataDir, ['plugin', 'update', 'orca-style-local'])
    expect(upToDate.code, upToDate.stderr).toBe(0)
    expect(upToDate.stdout).toContain('已是最新版本')

    await writeHostModule('v2', '1.1.0')
    const inspectV2 = await runCli(t.dataDir, ['plugin', 'inspect', '--update', 'orca-style-local', '--json'])
    expect(inspectV2.code, inspectV2.stderr).toBe(0)
    expect(inspectV2.stdout).not.toContain('async execute')
    expect(JSON.parse(inspectV2.stdout).review.version).toBe('1.1.0')
    const revV2 = (JSON.parse(inspectV2.stdout) as { revision: string }).revision
    const updated = await runCli(t.dataDir, ['plugin', 'update', 'orca-style-local', '--yes', '--expect-revision', revV2, '--json'])
    expect(updated.code, updated.stderr).toBe(0)
    expect(JSON.parse(updated.stdout).updated[0]).not.toHaveProperty('bundle')
    expect(JSON.parse(updated.stdout)).toMatchObject({
      updated: [{ id: 'orca-style-local', appliedVersion: '1.1.0', enabled: true }],
    })

    // 4. `latch plugin trust` lists, widens, and resets tool approval trust over host.sock.
    const trustSet = await runCli(t.dataDir, ['plugin', 'trust', 'orca-style-local', 'orca_ping', 'session', '--json'])
    expect(trustSet.code, trustSet.stderr).toBe(0)
    const toolsAfterSet = (JSON.parse(trustSet.stdout) as { tools: PluginToolTrustItem[] }).tools
    expect(toolsAfterSet).toContainEqual(expect.objectContaining({ name: 'orca_ping', trust: 'session' }))

    const trustReset = await runCli(t.dataDir, ['plugin', 'trust', 'orca-style-local', '--reset', '--json'])
    expect(trustReset.code, trustReset.stderr).toBe(0)
    const toolsAfterReset = (JSON.parse(trustReset.stdout) as { tools: PluginToolTrustItem[] }).tools
    expect(toolsAfterReset).toContainEqual(expect.objectContaining({ name: 'orca_ping', trust: 'ask' }))

    // 5. `latch plugin uninstall` alias removes the plugin cleanly.
    const uninstalled = await runCli(t.dataDir, ['plugin', 'uninstall', 'orca-style-local', '--yes', '--json'])
    expect(uninstalled.code, uninstalled.stderr).toBe(0)
    expect(JSON.parse(uninstalled.stdout)).toMatchObject({ removed: true })
  })

  it('resolves bare IDs independently of cwd and uses the protected reader for JSON bundles', async () => {
    const host = await start({ headless: true })
    const cwd = await tempDir()
    await mkdir(join(cwd, 'lark'))
    const inspect = (source: string) => runCli(host.dataDir, ['plugin', 'inspect', source, '--json'], { cwd })
    const official = await inspect('lark')
    expect(official.code, official.stderr).toBe(0)
    expect(JSON.parse(official.stdout).review.source.kind).toBe('catalog')
    const bundle = makeFormat2PluginBundle()
    await writeFile(join(cwd, 'legacy.json'), JSON.stringify(bundle))
    expect((await inspect('legacy.json')).code).toBe(0)
    const file = 'sample.latch-plugin.json'
    await writeFile(join(cwd, file), JSON.stringify(bundle))
    const local = await inspect(file)
    expect(local.code, local.stderr).toBe(0)
    expect(JSON.parse(local.stdout).review.source.source.kind).toBe('local-bundle')
    await symlink(join(cwd, file), join(cwd, 'linked.latch-plugin.json'))
    expect((await inspect('./linked.latch-plugin.json')).code).toBe(1)
    bundle.files.push({ path: 'extra.txt', content: 'ghp_' + 'A'.repeat(36) })
    await writeFile(join(cwd, file), JSON.stringify(bundle))
    const denied = await inspect(file)
    expect(denied.code).toBe(1)
    expect(denied.stdout + denied.stderr).not.toContain(bundle.files.at(-1)!.content)
  })

  it('checks the official source for update previews and again before applying, without falling back to stale releases', async () => {
    const github = officialCatalogFixture()
    let offline = false
    const host = await start({
      headless: true,
      pluginRegistryFetch: async (url, init) => (offline ? new Response(null, { status: 429 }) : github.fetch(url, init)),
    })
    const id = 'context-insights'
    const run = (...args: string[]) => runCli(host.dataDir, ['plugin', ...args, '--json'])
    const current = await run('inspect', id)
    expect(current.code, current.stderr).toBe(0)
    const original = JSON.parse(current.stdout).revision
    const installed = await run('add', id, '--yes', '--expect-revision', original)
    expect(installed.code, installed.stderr).toBe(0)
    github.publishContext('9.0.0', '\n// v9\n')
    const preview = await run('inspect', '--update', id)
    expect(preview.code, preview.stderr).toBe(0)
    expect(JSON.parse(preview.stdout).review.version).toBe('9.0.0')
    expect(JSON.parse((await run('inspect', id)).stdout).revision).toBe(original)
    github.publishContext('9.1.0', '\n// v9.1\n')
    expect((await run('update', id, '--yes', '--expect-revision', JSON.parse(preview.stdout).revision)).stderr).toContain(
      '--expect-revision',
    )
    offline = true
    const checked = await run('update', id)
    expect(checked.code).toBe(1)
    expect(checked.stderr).toContain('未能检查官方目录')
    expect(JSON.parse((await run('inspect', id)).stdout).revision).toBe(original)
  })

  it('reviews and binds a model-service-only package even without executable content', async () => {
    const host = await start({ headless: true })
    const file = join(await tempDir(), 'model.latch-plugin.json')
    const bundle = {
      manifest: {
        formatVersion: 1,
        id: 'only-model',
        name: 'Local model',
        version: '1.0.0',
        description: 'Local model',
        settings: [
          { key: 'port', title: 'Port', type: 'number', default: 8765 },
          { key: 'key', title: 'API Key', type: 'secret' },
        ],
        modelServices: [
          { id: 'local', name: 'Local', kind: 'openai-compatible', port: { setting: 'port' }, path: '/v1', key: { setting: 'key' } },
        ],
      },
      files: [],
    }
    await writeFile(file, JSON.stringify(bundle))
    const inspected = await runCli(host.dataDir, ['plugin', 'inspect', file, '--json'])
    expect(inspected.code, inspected.stderr).toBe(0)
    const { revision, review } = JSON.parse(inspected.stdout)
    expect(review).toMatchObject({ confirmationRequired: true, wiring: { widens: true, hash: expect.stringMatching(/^[a-f0-9]{64}$/u) } })
    expect(review.executionHash).toBeUndefined()
    expect((await runCli(host.dataDir, ['plugin', 'inspect', file])).stdout).toContain('127.0.0.1:8765/v1')
    const args = ['plugin', 'add', file, '--yes', '--expect-revision', revision, '--json']
    expect((await runCli(host.dataDir, args)).stderr).toContain('--expect-wiring')
    expect((await runCli(host.dataDir, [...args, '--expect-wiring', 'a'.repeat(64)])).stderr).toContain('--expect-wiring')
    const added = await runCli(host.dataDir, [...args, '--expect-wiring', review.wiring.hash])
    expect(added.code, added.stderr).toBe(0)
    expect(JSON.parse(added.stdout).package.appliedRevision).toBe(revision)
  })

  it('requires a separate, revocable SSH device grant for official Lark direct replies', async () => {
    let elapsed = 0
    const t = await start({ headless: true, now: () => Date.now() + elapsed })
    // Real >64 KiB official catalog plugin (`lark`) inspects and installs cleanly via `latch plugin add lark`.
    const larkInspect = await runCli(t.dataDir, ['plugin', 'inspect', 'lark', '--json'])
    expect(larkInspect.code, larkInspect.stderr).toBe(0)
    const larkRev = (JSON.parse(larkInspect.stdout) as { revision: string }).revision
    const larkAdd = await runCli(t.dataDir, ['plugin', 'add', 'lark', '--yes', '--expect-revision', larkRev, '--json'])
    expect(larkAdd.code, larkAdd.stderr).toBe(0)
    expect((JSON.parse(larkAdd.stdout) as { package: PluginPackageDetail }).package).toMatchObject({
      id: 'lark',
      enabled: true,
      appliedRevision: larkRev,
    })
    const installId = (JSON.parse(larkAdd.stdout) as { package: PluginPackageDetail }).package.review.installId
    const scopes = ['view', 'run', 'approve:standard', 'approve:elevated'] as const
    const enroll = () => t.enroll({ listener: 'loopback-tcp', scopes: [...scopes], dataScope: 'all' })
    const owner = await enroll()
    const other = await enroll()
    const route = 'api/cli/plugins/lark/auto-reply'
    const submit = (deviceId: string, body?: unknown) =>
      t.raw('unix', route, {
        headers: { 'x-latch-ssh-device-id': deviceId },
        ...(body ? { method: 'PUT', body } : {}),
      })
    const prepare = (device: typeof owner, body: unknown) => device.request('plugins/lark/auto-reply/prepare', { method: 'POST', body })
    const request = async (deviceId: string, body?: unknown) => {
      const device = [owner, other].find(item => item.id === deviceId)
      if (body && device) {
        const result = await prepare(device, body)
        if (result.status !== 202) return result
      }
      return submit(deviceId, body)
    }
    const change = (enabled: boolean) => ({ enabled, installId, appliedRevision: larkRev, requestId: randomUUID() })
    expect((await t.raw('unix', route)).status).toBe(403)
    expect((await request('cli', change(true))).status).toBe(403)
    expect((await owner.request('cli/plugins/lark/auto-reply', { headers: { 'x-latch-ssh-device-id': other.id } })).status).toBe(404)
    expect(await (await request(owner.id)).json()).toEqual({ available: true, enabled: false })
    expect((await request(owner.id, { ...change(true), deviceId: other.id })).status).toBe(400)
    expect((await request(owner.id, { ...change(true), installId: 'x'.repeat(22) })).status).toBe(409)
    const grant = change(true)
    expect((await submit(owner.id, grant)).status).toBe(409)
    expect((await prepare(owner, grant)).status).toBe(202)
    elapsed += 60_001
    expect((await submit(owner.id, grant)).status).toBe(409)
    expect((await prepare(owner, grant)).status).toBe(202)
    expect(await (await request(owner.id)).json()).toMatchObject({ enabled: false })
    expect((await submit(other.id, grant)).status).toBe(409)
    expect((await submit(owner.id, { ...grant, enabled: false })).status).toBe(409)
    expect((await submit(owner.id, change(true))).status).toBe(409)
    expect(await (await submit(owner.id, grant)).json()).toMatchObject({ enabled: true })
    expect((await submit(owner.id, grant)).status).toBe(409)
    expect(t.host.security.audit.lastOf('plugin.package.changed')).toMatchObject({
      actor: { listener: 'cli', deviceId: owner.id },
      detail: { operation: 'lark-auto-reply-on' },
    })
    expect((await request(other.id, change(true))).status).toBe(409)
    const original = t.host.security.presence.activeBlockingTasks.bind(t.host.security.presence)
    t.host.security.presence.activeBlockingTasks = async () => [{ id: 'task-l3', title: 'Full Access Run', harnessId: 'claude' }]
    try {
      expect(await (await request(other.id, change(false))).json()).toMatchObject({ enabled: false })
      expect((await request(owner.id, change(true))).status).toBe(409)
    } finally {
      t.host.security.presence.activeBlockingTasks = original
    }
    expect(await (await request(owner.id, grant)).json()).toMatchObject({ enabled: false })
    expect(await (await request(owner.id, change(true))).json()).toMatchObject({ enabled: true })
    const devices = t.host.security.devices
    const pending = change(true)
    expect((await prepare(owner, pending)).status).toBe(202)
    await devices.changeScopes(owner.id, { scopes: ['view', 'run', 'approve:standard'] }, { listener: 'cli' }, 'none')
    expect((await request(owner.id, change(true))).status).toBe(403)
    await devices.changeScopes(owner.id, { scopes: [...scopes] }, { listener: 'cli' }, 'shell-local')
    expect((await submit(owner.id, pending)).status).toBe(409)
    expect(await (await request(owner.id)).json()).toMatchObject({ enabled: false })
    expect(await (await request(owner.id, change(true))).json()).toMatchObject({ enabled: true })
    await devices.revoke(owner.id, 'manual', { listener: 'cli' })
    expect(await (await request(other.id)).json()).toMatchObject({ enabled: false })
    expect((await prepare(owner, change(true))).status).toBe(401)
    expect((await submit(owner.id, change(true))).status).toBe(403)
    expect((await verifyAuditFile(join(t.dataDir, 'audit', 'audit.jsonl'))).ok).toBe(true)
  })
})
