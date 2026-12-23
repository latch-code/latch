import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HOST_API_VERSION,
  type AppSnapshot,
  type RemoteBrowseResult,
  type RemoteHarnessEntry,
  type RemoteProviderSummary,
} from '@latch-code/protocol'
import { HostConfig } from '../src/config.ts'
import { computerDirectory } from '../src/computer-directory.ts'
import { detectPresetCommands } from '../src/server.ts'
import { runLatch } from '../scripts/latch.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function tempDir(prefix = 'lt-cli-admin-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function start(options: Parameters<typeof startTestHost>[0] = {}): Promise<TestHost> {
  const host = await startTestHost(options)
  cleanups.push(() => host.close())
  return host
}

describe('host runtime metadata and headless preset auto-binding', () => {
  it('exposes runtime info in /host-info and snapshot.host while keeping public /health minimal', async () => {
    const t = await start({ headless: true })
    const health = (await (await t.raw('unix', 'api/health')).json()) as Record<string, unknown>
    expect(health).toEqual({ ok: true, hostId: t.host.hostId, apiVersion: HOST_API_VERSION, uiMode: t.host.uiMode })

    const info = (await (await t.raw('unix', 'api/host-info')).json()) as {
      runtime?: { platform: string; headless: boolean; presenceBackend: string }
      terminals?: number
    }
    expect(info.runtime?.headless).toBe(true)
    expect(info.terminals).toBe(0)

    const device = await t.enroll({ listener: 'unix', name: 'Runtime test' })
    const snapshot = await device.json<AppSnapshot>('snapshot')
    expect(snapshot.host.runtime?.headless).toBe(true)
  })

  it('auto-binds official preset on PATH when headless, records preset audit, and never re-adds a removed preset', async () => {
    const binDir = await realpath(await tempDir('lt-bin-'))
    // Fake `opencode` executable matching `opencode --version` minimum check without touching real user binaries.
    const fakeOpencode = join(binDir, 'opencode')
    await writeFile(fakeOpencode, `#!${process.execPath}\nconsole.log('99.0.0')\n`, { mode: 0o755 })
    await chmod(fakeOpencode, 0o755)

    const dataDir = await tempDir('lt-headless-data-')
    const workspaceRoot = await tempDir('lt-headless-ws-')
    const first = await startTestHost({
      headless: true,
      commandDirectories: () => [binDir],
      pathDirectories: () => [binDir],
      detectPreset: detectPresetCommands,
      dataDir,
      workspaceRoot,
    })
    try {
      expect(first.host.config.settings().agents.some(agent => agent.presetId === 'opencode' && agent.enabled)).toBe(true)
      const audit = first.host.security.audit.lastOf('agent.defined')
      expect(audit).toMatchObject({
        stepup: 'preset',
        detail: { agentId: 'opencode', created: true },
      })

      // Disabling via CLI admin keeps presetBindings tombstoned.
      const res = await first.raw('unix', 'api/cli/harnesses/opencode/disable', { method: 'POST', body: {} })
      expect(res.status).toBe(200)
      expect(first.host.config.settings().agents.find(agent => agent.presetId === 'opencode')?.enabled).toBe(false)
    } finally {
      await first.close()
    }

    // Remove the disabled agent record so only presetBindings remains; restarting headless must NOT re-add it.
    const cfg = await HostConfig.open(dataDir)
    await cfg.updateSettings(draft => {
      draft.agents = draft.agents.filter(agent => agent.id !== 'opencode')
    })
    const second = await startTestHost({
      headless: true,
      commandDirectories: () => [binDir],
      pathDirectories: () => [binDir],
      detectPreset: detectPresetCommands,
      dataDir,
      workspaceRoot,
    })
    try {
      expect(second.host.config.settings().agents.some(agent => agent.presetId === 'opencode')).toBe(false)
    } finally {
      await second.close()
    }
  })
})

describe('local host.sock cli-admin routes', () => {
  it('strictly refuses loopback-tcp callers (401 anonymous / 404 device) and authenticated unix devices (403 cli-only)', async () => {
    const t = await start()
    const tcpAnon = await t.raw('loopback-tcp', 'api/cli/projects', { method: 'GET' })
    expect(tcpAnon.status).toBe(401)

    const tcpDevice = await t.enroll({ listener: 'loopback-tcp', name: 'Browser on loopback' })
    const tcpAuthed = await tcpDevice.request('cli/projects', { method: 'GET' })
    expect(tcpAuthed.status).toBe(404)

    const unixDevice = await t.enroll({ listener: 'unix', name: 'Desktop app' })
    const devRes = await unixDevice.request('cli/projects', { method: 'GET' })
    expect(devRes.status).toBe(403)
    expect(await devRes.json()).toMatchObject({ error: 'cli-only' })

    const browseDev = await unixDevice.request('cli/fs/browse', { method: 'POST', body: {} })
    expect(browseDev.status).toBe(403)
  })

  it('browses directories with git repo detection, symlink-dir, hidden toggle, and protected path refusal annotations', async () => {
    const t = await start()
    const base = await tempDir('lt-browse-')
    await mkdir(join(base, 'repo', '.git'), { recursive: true })
    await mkdir(join(base, 'plain'), { recursive: true })
    await mkdir(join(base, '.hidden-dir'), { recursive: true })
    await writeFile(join(base, 'not-a-dir.txt'), 'hello')
    await symlink(join(base, 'plain'), join(base, 'link-to-plain'))

    const res1 = await t.raw('unix', 'api/cli/fs/browse', { method: 'POST', body: { path: base } })
    expect(res1.status).toBe(200)
    const body1 = (await res1.json()) as RemoteBrowseResult
    expect(body1.source).toBe('latch')
    expect(body1.entries.map(item => item.name)).toEqual(['link-to-plain', 'plain', 'repo'])
    expect(body1.entries.find(item => item.name === 'repo')?.isGitRepo).toBe(true)
    expect(body1.entries.find(item => item.name === 'link-to-plain')?.kind).toBe('symlink-dir')

    const resHidden = await t.raw('unix', 'api/cli/fs/browse', { method: 'POST', body: { path: base, showHidden: true } })
    const bodyHidden = (await resHidden.json()) as RemoteBrowseResult
    expect(bodyHidden.entries.some(item => item.name === '.hidden-dir')).toBe(true)

    // Register `repo` as a project and verify `projectId` annotation appears in browse.
    const addRes = await t.raw('unix', 'api/cli/projects', {
      method: 'POST',
      body: { paths: [join(base, 'repo')], name: 'My Repo' },
    })
    expect(addRes.status).toBe(201)
    const added = (await addRes.json()) as { workspace: { id: string } }

    const res2 = await t.raw('unix', 'api/cli/fs/browse', { method: 'POST', body: { path: base } })
    const body2 = (await res2.json()) as RemoteBrowseResult
    expect(body2.entries.find(item => item.name === 'repo')?.projectId).toBe(added.workspace.id)

    // Browsing the Host dataDir parent marks the Host dataDir as refused by R1-R10.
    const parentBrowse = await t.raw('unix', 'api/cli/fs/browse', { method: 'POST', body: { path: t.root } })
    const parentBody = (await parentBrowse.json()) as RemoteBrowseResult
    const dataEntry = parentBody.entries.find(item => item.name === 'data')
    expect(dataEntry?.refusedCode).toBeTruthy()
    expect(dataEntry?.refusedReason).toBeTruthy()
  })

  it('manages projects, harnesses, and write-only providers over host.sock with explicit custom origin confirmation', async () => {
    const t = await start()
    const base = await tempDir('lt-manage-')
    const folderA = join(base, 'alpha')
    const folderB = join(base, 'beta')
    await mkdir(folderA, { recursive: true })
    await mkdir(folderB, { recursive: true })

    // Live project add, add-folder, list, remove
    const createdRes = await t.raw('unix', 'api/cli/projects', {
      method: 'POST',
      body: { paths: [folderA], name: 'Alpha' },
    })
    expect(createdRes.status).toBe(201)
    const created = (await createdRes.json()) as { workspace: { id: string } }

    const folderRes = await t.raw('unix', `api/cli/projects/${created.workspace.id}/folders`, {
      method: 'POST',
      body: { paths: [folderB] },
    })
    expect(folderRes.status).toBe(200)
    expect(t.host.config.settings().workspaces.find(w => w.id === created.workspace.id)?.folders).toHaveLength(2)

    const delRes = await t.raw('unix', `api/cli/projects/${created.workspace.id}`, { method: 'DELETE' })
    expect(delRes.status).toBe(200)
    expect(t.host.config.settings().workspaces.some(w => w.id === created.workspace.id)).toBe(false)

    // Harnesses list
    const harnessesRes = await t.raw('unix', 'api/cli/harnesses', { method: 'GET' })
    expect(harnessesRes.status).toBe(200)
    const harnessesBody = (await harnessesRes.json()) as { harnesses: RemoteHarnessEntry[] }
    expect(harnessesBody.harnesses.length).toBeGreaterThan(0)

    // Custom provider without origin confirmation is rejected with 409 confirm-origin-required
    const unconfirmedRes = await t.raw('unix', 'api/cli/providers', {
      method: 'POST',
      body: {
        name: 'Custom LLM',
        kind: 'openai-compatible',
        baseURL: 'https://custom.example.test/v1',
        apiKey: 'sk-test-secret-value-never-returned',
        models: ['test-model'],
        defaultModel: 'test-model',
      },
    })
    expect(unconfirmedRes.status).toBe(409)
    expect(await unconfirmedRes.json()).toMatchObject({ error: 'origin-confirmation-required' })

    // Confirmed custom provider succeeds and NEVER returns the API key
    const confirmedRes = await t.raw('unix', 'api/cli/providers', {
      method: 'POST',
      body: {
        name: 'Custom LLM',
        kind: 'openai-compatible',
        baseURL: 'https://custom.example.test/v1',
        apiKey: 'sk-test-secret-value-never-returned',
        models: ['test-model'],
        defaultModel: 'test-model',
        confirmOrigin: true,
        expectedOrigin: 'https://custom.example.test',
      },
    })
    expect(confirmedRes.status).toBe(201)
    const rawConfirmedText = await confirmedRes.text()
    expect(rawConfirmedText).not.toContain('sk-test-secret-value-never-returned')
    const confirmed = JSON.parse(rawConfirmedText) as { provider: RemoteProviderSummary }
    expect(confirmed.provider.hasKey).toBe(true)
    expect(confirmed.provider.originConfirmed).toBe(true)

    // List providers also never leaks keys
    const listProvRes = await t.raw('unix', 'api/cli/providers', { method: 'GET' })
    const listProvText = await listProvRes.text()
    expect(listProvText).not.toContain('sk-test-secret-value-never-returned')

    // Rotate key + remove provider
    const rotateRes = await t.raw('unix', `api/cli/providers/${confirmed.provider.id}/key`, {
      method: 'POST',
      body: { apiKey: 'sk-rotated-secret-value' },
    })
    expect(rotateRes.status).toBe(200)
    expect(await rotateRes.text()).not.toContain('sk-rotated-secret-value')

    const rmProvRes = await t.raw('unix', `api/cli/providers/${confirmed.provider.id}`, { method: 'DELETE' })
    expect(rmProvRes.status).toBe(200)
  })

  it('blocks sensitive CLI mutations with 409 presence-blocked while a full-access L3 session is active', async () => {
    const t = await start()
    const base = await tempDir('lt-l3-')
    const folder = join(base, 'repo')
    await mkdir(folder, { recursive: true })

    // Stub activeBlockingTasks on the live PresenceService to simulate an active L3 external Harness session.
    const original = t.host.security.presence.activeBlockingTasks.bind(t.host.security.presence)
    t.host.security.presence.activeBlockingTasks = async () => [{ id: 'task-l3', title: 'External L3', harnessId: 'claude' }]
    try {
      const addProj = await t.raw('unix', 'api/cli/projects', {
        method: 'POST',
        body: { paths: [folder] },
      })
      expect(addProj.status).toBe(409)
      expect(await addProj.json()).toMatchObject({ error: 'presence-blocked' })

      const addProv = await t.raw('unix', 'api/cli/providers', {
        method: 'POST',
        body: {
          name: 'OpenAI',
          kind: 'openai-responses',
          baseURL: 'https://api.openai.com/v1',
          models: ['gpt-4.1'],
        },
      })
      expect(addProv.status).toBe(409)
      expect(await addProv.json()).toMatchObject({ error: 'presence-blocked' })

      // Read-only browse stays allowed even during active L3 sessions.
      const browse = await t.raw('unix', 'api/cli/fs/browse', { method: 'POST', body: { path: base } })
      expect(browse.status).toBe(200)
    } finally {
      t.host.security.presence.activeBlockingTasks = original
    }
  })

  it('projects non-sensitive schedules, boardGroup, icon and timezone in computerDirectory without leaking prompts', () => {
    const snapshot: AppSnapshot = {
      instanceId: 'inst-1',
      device: { id: 'dev-1', name: 'Mac', scopes: ['view', 'run'], dataScope: 'all', listener: 'tls', status: 'active' } as never,
      host: { hostId: 'a'.repeat(52), devMode: false, presence: { status: 'unavailable' }, tls: null },
      tasks: [
        {
          id: 'task-1',
          title: 'Build feature',
          status: 'running',
          updatedAt: '2026-12-22T10:00:00.000Z',
          harnessId: 'codex-work',
          board: { group: 'running', card: true },
        } as never,
        { id: 'task-2', title: 'Old one', status: 'idle', updatedAt: '2026-12-21T10:00:00.000Z', harnessId: 'removed' } as never,
      ],
      approvals: [],
      demo: false,
      hostName: 'devbox',
      timezone: 'Asia/Shanghai',
      customAgents: [{ id: 'agt_11111111-1111-1111-1111-111111111111', name: 'Ops', available: true } as never],
      automations: [
        {
          id: 'auto-1',
          revision: 1,
          name: 'Nightly Check',
          customAgentId: 'agt_11111111-1111-1111-1111-111111111111',
          schedule: { kind: 'daily', time: '09:00' },
          notify: true,
          enabled: true,
          state: 'ready',
          nextRunAt: '2026-12-23T01:00:00.000Z',
          lastRun: { at: '2026-12-22T01:00:00.000Z', state: 'completed', trigger: 'schedule' },
        },
      ],
    }
    const dir = computerDirectory(snapshot, { mark: id => (id === 'codex-work' ? 'codex' : undefined) })
    expect(dir.directory.timezone).toBe('Asia/Shanghai')
    // The icon's name crosses, not the ID its owner gave the Harness; one this Host no longer knows has none.
    expect(dir.tasks).toEqual([
      {
        id: 'task-1',
        status: 'running',
        updatedAt: '2026-12-22T10:00:00.000Z',
        title: 'Build feature',
        mark: 'codex',
        board: { group: 'running' },
      },
      { id: 'task-2', status: 'idle', updatedAt: '2026-12-21T10:00:00.000Z', title: 'Old one' },
    ])
    expect(computerDirectory(snapshot).tasks[0]).not.toHaveProperty('mark')
    expect(dir.directory.schedules).toEqual([
      {
        id: 'auto-1',
        name: 'Nightly Check',
        customAgentId: 'agt_11111111-1111-1111-1111-111111111111',
        agentName: 'Ops',
        enabled: true,
        state: 'ready',
        nextRunAt: '2026-12-23T01:00:00.000Z',
        lastRunAt: '2026-12-22T01:00:00.000Z',
        lastRunState: 'completed',
      },
    ])
  })

  it('supports latch host doctor, host stop, and redacted host logs (refusing symlinks)', async () => {
    const dataDir = await tempDir('lt-doc-')
    await chmod(dataDir, 0o700)
    const fakeToken = `lmg1.${'A'.repeat(43)}`
    await writeFile(join(dataDir, 'host.log'), `line1 ok\nline2 token ${fakeToken}\nline3 done\n`, { mode: 0o600 })
    const runCli = async (...args: string[]) => {
      let stdout = ''
      let stderr = ''
      const code = await runLatch(args, {
        stdout: { write: s => (stdout += s), isTTY: false },
        stderr: { write: s => (stderr += s) },
        stdin: { isTTY: false },
        readSecret: async () => '',
        readLine: async () => '',
        env: process.env,
        cwd: dataDir,
        program: 'latch',
      })
      return { code, stdout, stderr }
    }

    const doc = await runCli('host', 'doctor', '--json', '--data-dir', dataDir)
    expect(doc.code).toBe(0)
    const report = JSON.parse(doc.stdout)
    expect(report).toMatchObject({
      apiVersion: 1,
      hostStatus: 'stopped',
      dataDir,
      nodeCompatible: true,
    })
    expect(report.issues.some((i: { code: string }) => i.code === 'host-stopped')).toBe(true)

    const logs = await runCli('host', 'logs', '--lines', '2', '--json', '--data-dir', dataDir)
    expect(logs.code).toBe(0)
    const parsedLogs = JSON.parse(logs.stdout)
    expect(parsedLogs.truncated).toBe(true)
    expect(parsedLogs.lines).toHaveLength(2)
    expect(parsedLogs.lines.join('\n')).not.toContain(fakeToken)
    expect(parsedLogs.lines[0]).toContain('[redacted]')
    expect(parsedLogs.lines[1]).toBe('line3 done')

    const stop = await runCli('host', 'stop', '--json', '--data-dir', dataDir)
    expect(stop.code).toBe(0)
    expect(JSON.parse(stop.stdout)).toEqual({ status: 'not-running' })

    const symDir = await tempDir('lt-sym-')
    const realFile = join(symDir, 'real.txt')
    await writeFile(realFile, 'secret')
    await symlink(realFile, join(symDir, 'host.log'))
    const symLogs = await runCli('host', 'logs', '--json', '--data-dir', symDir)
    expect(symLogs.code).toBe(1)
  })
})
