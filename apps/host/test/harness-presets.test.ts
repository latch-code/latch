import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentRecord, AgentSettings, HarnessInfo } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { createAcpAgentPlugin, forgetCommandLookups, personPathDirectories } from '@latch-code/harness-acp'
import { AuditLog } from '../src/audit.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { resolveAccountDirectory } from '../src/harness-account.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  forgetCommandLookups()
  vi.unstubAllEnvs()
})

const ADMIN = ['view', 'run', 'approve:standard', 'admin'] as const
/** The Host's own preset: `goose acp`, no variables. */
const GOOSE = { id: 'goose', name: 'Goose', presetId: 'goose', command: 'goose', args: ['acp'], env: {} }

async function folder(prefix: string): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  cleanups.push(() => rm(path, { recursive: true, force: true }))
  return path
}

/** A program named `name` in `bin` that runs the fake ACP agent with its state under `root`. */
async function program(bin: string, name: string, root: string): Promise<string> {
  await mkdir(bin, { recursive: true })
  const path = join(bin, name)
  await writeFile(
    path,
    `#!/bin/sh\nexport FAKE_ACP_STATE='${join(root, `${name}-state.json`)}'\nexec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"\n`,
  )
  await chmod(path, 0o755)
  return path
}

async function body<T = Record<string, unknown>>(response: Response): Promise<T> {
  const text = await response.text()
  return (text ? JSON.parse(text) : undefined) as T
}

async function audit(t: TestHost): Promise<Array<{ action: string; stepup: string; detail: Record<string, unknown> }>> {
  return (await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
}

async function presetHost(directories: () => readonly string[], dataDir?: string, path?: () => readonly string[], workspaceRoot?: string) {
  const t = await startTestHost({
    agentPlugin: (agent: AgentRecord) => createAcpAgentPlugin(agent, { stopGraceMs: 100, cancelGraceMs: 500 }),
    commandDirectories: directories,
    ...(path ? { pathDirectories: path } : {}),
    ...(dataDir ? { dataDir } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
  })
  cleanups.push(() => t.close())
  forgetCommandLookups()
  const desktop = await t.enroll({ listener: 'unix' })
  const browser = await t.enroll({ scopes: [...ADMIN] })
  return { t, desktop, browser, asked: t.presence.requests.length }
}

async function harnessOn(device: Awaited<ReturnType<TestHost['enroll']>>, id: string): Promise<HarnessInfo | undefined> {
  return (await device.json<{ catalog: { harnesses: HarnessInfo[] } }>('snapshot')).catalog.harnesses.find(item => item.id === id)
}

async function startOn(t: TestHost, device: Awaited<ReturnType<TestHost['enroll']>>, harnessId: string, prompt = 'echo hi') {
  const response = await device.request('tasks', { body: { prompt, requestId: randomUUID(), mode: 'agent', harnessId } })
  return { response, result: await body<{ sessionId?: string; error?: string }>(response) }
}

describe("a preset's own command", () => {
  it('protects the XDG default account directories goose selects on macOS with a non-absolute home override', async () => {
    const home = await folder('latch-goose-home-')
    const configuredData = join(home, 'xdg-data')
    const configDirectory = join(home, '.config', 'goose')
    const dataDirectory = join(configuredData, 'goose')
    const separate = join(home, 'separate')
    for (const path of [configDirectory, dataDirectory, separate]) await mkdir(path, { recursive: true })
    const env: Record<string, string> = {
      GOOSE_PATH_ROOT: '~/relative',
      XDG_CONFIG_HOME: '~/.custom-config',
      XDG_DATA_HOME: configuredData,
    }
    const bind = (path: string) =>
      resolveAccountDirectory({
        path,
        home,
        presetId: 'goose',
        protected: [],
        projects: [],
        agents: [],
        retired: [],
        inherited: n => env[n],
      })
    for (const path of [configDirectory, dataDirectory]) await expect(bind(path)).rejects.toMatchObject({ code: 'agent-account-bound' })
    await expect(bind(separate)).resolves.toBe(separate)
  })

  it('refuses account folders that overlap a default or protected directory through a link', async () => {
    const root = await folder('latch-account-roots-')
    const home = join(root, 'home')
    const defaultAccount = join(root, 'default-goose')
    const credentialStore = join(root, 'credentials')
    const generalHomeBase = join(root, 'general')
    const general = join(generalHomeBase, 'agent-homes', 'account')
    const legacyWorkspaceRoot = join(root, 'legacy')
    const legacy = join(legacyWorkspaceRoot, 'account')
    for (const directory of [home, join(defaultAccount, 'child'), credentialStore, general, legacy])
      await mkdir(directory, { recursive: true })
    const alias = join(root, 'default-link')
    await symlink(defaultAccount, alias, 'dir')
    await symlink(credentialStore, join(home, '.ssh'), 'dir')
    vi.stubEnv('HOME', home)
    vi.stubEnv('GOOSE_PATH_ROOT', alias)
    const t = await startTestHost({ generalHomeBase, generalHomeMigration: true, legacyWorkspaceRoot })
    cleanups.push(() => t.close())
    const desktop = await t.enroll({ listener: 'unix' })
    const { id: _id, ...preset } = GOOSE
    for (const accountDirectory of [defaultAccount, join(defaultAccount, 'child')])
      expect(await body(await desktop.request('agents', { body: { ...preset, accountDirectory } }))).toMatchObject({
        error: 'agent-account-bound',
      })
    for (const accountDirectory of [credentialStore, general, legacy])
      expect(await body(await desktop.request('agents', { body: { ...preset, accountDirectory } }))).toMatchObject({
        error: 'agent-account-overlap',
      })
  })

  it('binds a second account only on the Host and keeps its directory out of the catalog and audit', async () => {
    const root = await folder('latch-accounts-')
    const work = await folder('latch-account-work-')
    const personal = await folder('latch-account-personal-')
    await program(join(root, 'bin'), 'goose', root)
    const { id: _id, ...preset } = GOOSE
    const { t, desktop, browser } = await presetHost(() => [join(root, 'bin')])
    const workInput = { ...preset, name: 'goose · Work', accountDirectory: work }
    expect(await body(await browser.request('agents', { body: workInput }))).toMatchObject({ error: 'local-only' })
    const first = await desktop.request('agents', { body: workInput })
    expect(await body(first)).toMatchObject({ error: 'stepup-required' })
    expect(t.presence.requests.at(-1)?.preview.lines).toContainEqual({ label: '账号配置目录', value: work })
    const add = async (name: string, accountDirectory: string) =>
      (await desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: { ...preset, name, accountDirectory } })).agent
    const a = await add(workInput.name, work)
    const b = await add('goose · Personal', personal)
    expect(a).toMatchObject({ name: workInput.name, account: true, presetId: 'goose' })
    expect(a.id).not.toBe(b.id)
    expect(a.id).not.toBe('goose')
    expect(await harnessOn(browser, b.id)).toMatchObject({ presetId: 'goose', account: true })
    const duplicate = await desktop.request('agents', { body: workInput })
    expect(duplicate.status).toBe(409)
    expect(await body(duplicate)).toMatchObject({ error: 'agent-account-bound', agentId: a.id })
    const remoteDuplicate = await body(await browser.request('agents', { body: workInput }))
    expect(remoteDuplicate).toMatchObject({ error: 'local-only' })
    expect(remoteDuplicate).not.toHaveProperty('agentId')
    const child = join(work, 'child')
    await mkdir(child)
    const alias = join(root, 'work-link')
    await symlink(work, alias, 'dir')
    expect(await body(await desktop.request('agents', { body: { ...workInput, accountDirectory: alias } }))).toMatchObject({
      error: 'agent-account-bound',
      agentId: a.id,
    })
    for (const conflicting of [
      { ...workInput, accountDirectory: join(alias, 'child') },
      { ...workInput, presetId: 'codex', command: 'codex', args: ['app-server'] },
    ]) {
      const conflict = await body(await desktop.request('agents', { body: conflicting }))
      expect(conflict).toMatchObject({ error: 'agent-account-bound' })
      expect(conflict).not.toHaveProperty('agentId')
    }
    expect((await desktop.request(`agents/${a.id}`, { method: 'PUT', body: { accountDirectory: personal } })).ok).toBe(false)
    expect((await desktop.request('agents', { body: GOOSE })).status).toBe(201)
    expect((await harnessOn(browser, 'goose'))?.account).toBeUndefined()
    expect(JSON.stringify([a, b, await browser.json('snapshot'), await audit(t)])).not.toContain(work)
    expect((await desktop.request(`agents/${a.id}`, { method: 'DELETE' })).ok).toBe(true)
    expect(await realpath(work)).toBe(work)
    expect(await harnessOn(browser, b.id)).toBeDefined()
  })

  it('protects a bound account from file previews and project grants through removal and restart', async () => {
    const root = await folder('latch-account-retirement-')
    const accountDirectory = join(root, 'WorkAccount')
    const dataDir = join(root, 'data')
    const workspaceRoot = join(root, 'workspace')
    const file = join(accountDirectory, 'notes.txt')
    await mkdir(accountDirectory)
    await writeFile(file, 'fixture notes')
    const { id: _id, ...preset } = GOOSE
    let t = await startTestHost({ dataDir, workspaceRoot })
    cleanups.push(() => t.close())
    let desktop = await t.enroll({ listener: 'unix' })
    const session = await desktop.json<{ sessionId: string }>('tasks', {
      body: { prompt: `Read ${file}`, requestId: randomUUID(), mode: 'chat', harnessId: 'standard' },
    })
    const preview = () =>
      desktop.json<{ files: Array<{ status: string; file?: { handle: string } }> }>(`tasks/${session.sessionId}/files/resolve`, {
        body: { paths: [file] },
      })
    await expect.poll(preview).toMatchObject({ files: [{ status: 'ok' }] })
    const handle = (await preview()).files[0]!.file!.handle
    const input = { ...preset, accountDirectory }
    const { agent } = await desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: input })
    expect(await preview()).toMatchObject({ files: [{ status: 'protected' }] })
    expect(await body(await desktop.request(`files/${handle}`))).toMatchObject({ error: 'file-protected' })
    const grant = async () => body(await desktop.addFolders({ paths: [accountDirectory] }))
    expect(await grant()).toMatchObject({ error: 'workspace-folders-refused', refused: [{ code: 'workspace-overlap' }] })
    await desktop.json(`agents/${agent.id}`, { method: 'DELETE' })
    expect(await preview()).toMatchObject({ files: [{ status: 'protected' }] })
    expect(await grant()).toMatchObject({ error: 'workspace-folders-refused' })
    await t.close()
    t = await startTestHost({ dataDir, workspaceRoot })
    desktop = await t.enroll({ listener: 'unix' })
    expect(await preview()).toMatchObject({ files: [{ status: 'protected' }] })
    expect(await grant()).toMatchObject({ error: 'workspace-folders-refused' })
    expect(await readFile(file, 'utf8')).toBe('fixture notes')
    const alias = join(root, 'account-link')
    await symlink(accountDirectory, alias, 'dir')
    const variant = `/System/Volumes/Data${join(root, 'workaccount')}`
    const restoredPath = process.platform === 'darwin' && (await realpath(variant).catch(() => undefined)) ? variant : alias
    const restored = await desktop.confirmedJson<{ agent: AgentSettings }>('agents', {
      body: { ...input, accountDirectory: restoredPath },
    })
    expect(restored.agent.id).toBe(agent.id)
    expect(JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8'))).toMatchObject({
      agents: [{ id: agent.id, accountDirectory }],
    })
  })

  it('is saved on this Mac without a confirmation, bound to the path the Host found, and on record as a preset', async () => {
    const root = await folder('latch-preset-')
    const path = await program(join(root, 'bin'), 'goose', root)
    const { t, desktop, asked } = await presetHost(() => [join(root, 'bin')])
    const saved = await desktop.request('agents', { body: GOOSE })
    expect(saved.status).toBe(201)
    expect(t.presence.requests).toHaveLength(asked)
    const record = JSON.parse(await readFile(join(t.dataDir, 'settings.json'), 'utf8')).agents.find(
      (agent: AgentRecord) => agent.id === 'goose',
    )
    expect(record.confirmedCommand).toBe(path)
    expect((await audit(t)).filter(item => item.action === 'agent.defined')).toMatchObject([
      { stepup: 'preset', detail: { agentId: 'goose', created: true } },
    ])
    const { result } = await startOn(t, desktop, 'goose')
    expect(result.sessionId).toEqual(expect.any(String))
  })

  it('asks the moment the definition differs from the preset, whatever the client calls it', async () => {
    const root = await folder('latch-preset-')
    const path = await program(join(root, 'bin'), 'goose', root)
    await program(join(root, 'bin'), 'pi', root)
    const { t, desktop } = await presetHost(() => [join(root, 'bin')])
    const variants = [
      { ...GOOSE, args: ['acp', '--extra'] },
      { ...GOOSE, args: [] },
      { ...GOOSE, env: { GOOSE_PROVIDER: 'x' } },
      { ...GOOSE, command: path },
      // Another preset's command under this preset's name.
      { ...GOOSE, command: 'pi', args: [] },
      // A preset's command with no preset named is a custom command.
      { id: 'goose', name: 'Goose', command: 'goose', args: ['acp'], env: {} },
    ]
    for (const variant of variants) {
      const before = t.presence.requests.length
      const response = await desktop.request('agents', { body: variant })
      expect.soft(response.status, JSON.stringify(variant)).toBe(403)
      expect.soft(await body(response)).toMatchObject({ error: 'stepup-required', confirmation: { action: 'harness.command.apply' } })
      expect.soft(t.presence.requests).toHaveLength(before + 1)
    }
    // An edit of a saved preset away from it asks too; a new name changes nothing that runs.
    await desktop.json('agents', { body: GOOSE })
    const edited = await desktop.request('agents/goose', { method: 'PUT', body: { args: ['acp', '--x'] } })
    expect(await body(edited)).toMatchObject({ error: 'stepup-required', confirmation: { action: 'harness.command.apply' } })
    const renamed = await desktop.request('agents/goose', { method: 'PUT', body: { name: 'Goose 2' } })
    expect(renamed.status).toBe(200)
  })

  it('is refused from any device but this Mac, as every Harness definition is', async () => {
    const root = await folder('latch-preset-')
    await program(join(root, 'bin'), 'goose', root)
    const { t, browser, asked } = await presetHost(() => [join(root, 'bin')])
    expect(await body(await browser.request('agents', { body: GOOSE }))).toMatchObject({ error: 'local-only' })
    const viewer = await t.enroll({ listener: 'unix', scopes: ['view', 'run'] })
    expect(await body(await viewer.request('agents', { body: GOOSE }))).toMatchObject({ error: 'scope-required', required: 'admin' })
    expect(t.presence.requests).toHaveLength(asked + 1)
    expect((await audit(t)).some(item => item.action === 'agent.defined')).toBe(false)
  })

  it('does not run another program found earlier on the lookup path, says so, and runs it once this Mac confirms it', async () => {
    const root = await folder('latch-preset-')
    const first = join(root, 'first')
    const earlier = join(root, 'earlier')
    await program(first, 'goose', root)
    let directories = [first]
    const { t, desktop, browser } = await presetHost(() => directories)
    await desktop.json('agents', { body: GOOSE })
    // Another `goose` shadows the one the definition is bound to.
    const shadow = await program(earlier, 'goose', root)
    directories = [earlier, first]
    forgetCommandLookups()
    for (const device of [desktop, browser]) {
      const { response, result } = await startOn(t, device, 'goose')
      expect.soft(response.status).toBe(409)
      // Refused before it starts: as moved, or as unavailable while the catalog says so.
      expect.soft(['harness-command-moved', 'harness-unavailable']).toContain(result.error)
    }
    // Every device is told why, so a page can offer the confirmation where it can be given.
    for (const device of [desktop, browser])
      expect.soft(await harnessOn(device, 'goose')).toMatchObject({ status: 'unavailable', statusReason: 'moved' })
    expect((await harnessOn(desktop, 'goose'))?.bound?.path).toBe(join(first, 'goose'))
    // Saving it as it is: refused from another device, asked on this Mac with the program it now finds.
    expect(await body(await browser.request('agents/goose', { method: 'PUT', body: { command: 'goose' } }))).toMatchObject({
      error: 'local-only',
    })
    const again = await desktop.request('agents/goose', { method: 'PUT', body: { command: 'goose' } })
    expect(await body(again)).toMatchObject({ error: 'stepup-required', confirmation: { action: 'harness.command.apply' } })
    expect(t.presence.requests.at(-1)?.preview.lines).toContainEqual({ label: '命令', value: shadow })
    await desktop.confirmedJson('agents/goose', { method: 'PUT', body: { command: 'goose' } })
    await expect.poll(async () => (await harnessOn(desktop, 'goose'))?.status).toBe('ready')
    const bound = await harnessOn(desktop, 'goose')
    expect(bound?.statusReason).toBeUndefined()
    expect(bound?.bound?.path).toBe(shadow)
  })

  it('is refused while a full-access session runs or waits, as a confirmation would be', async () => {
    const root = await folder('latch-preset-')
    await program(join(root, 'bin'), 'goose', root)
    const { t, desktop } = await presetHost(() => [join(root, 'bin')])
    const fake = {
      id: 'fake',
      name: 'Fake agent',
      command: process.execPath,
      args: [FAKE_ACP_AGENT],
      env: { FAKE_ACP_STATE: join(root, 'fake-state.json'), FAKE_ACP_MODES: 'read-only,auto' },
    }
    await desktop.confirmedJson('agents', { body: fake })
    const started = await desktop.confirmedJson<{ sessionId: string }>('tasks', {
      body: { prompt: 'delegate stop', requestId: randomUUID(), mode: 'agent', harnessId: 'fake' },
    })
    await expect
      .poll(() => t.host.bridge.approvals().filter(item => item.sessionId === started.sessionId).length, { timeout: 10_000 })
      .toBe(1)
    // During active L3, a preset command steps up to Touch ID (with active-L3 warning) rather than silently binding or failing 409.
    const stepped = await desktop.request('agents', { body: GOOSE })
    expect(stepped.status).toBe(403)
    const steppedBody = await body<{ error: string; confirmation: { id: string; action: string } }>(stepped)
    expect(steppedBody).toMatchObject({ error: 'stepup-required', confirmation: { action: 'harness.command.apply' } })
    expect(t.presence.requests.at(-1)?.preview.warnings).toContain(
      '当前有 1 个完全访问会话正在运行或等待审批，请确认这项操作由你本人发起。',
    )
    expect((await audit(t)).filter(item => item.action === 'agent.defined')).toHaveLength(1)
    // Even if L3 settles before the retry carrying x-latch-confirmation lands, the retry still consumes the Touch ID ticket.
    await desktop.json(`tasks/${started.sessionId}/cancel`, { method: 'POST', body: {} })
    await expect
      .poll(async () => (await t.host.bridge.detail(started.sessionId)).summary.status, { timeout: 10_000 })
      .not.toMatch(/running|waiting/u)
    const confirmed = await desktop.request('agents', {
      body: GOOSE,
      headers: { 'x-latch-confirmation': steppedBody.confirmation.id },
    })
    expect(confirmed.status).toBe(201)
    expect((await audit(t)).filter(item => item.action === 'agent.defined').at(-1)).toMatchObject({ stepup: 'lpc-local' })
  })

  it('binds a preset saved before definitions were bound at its first start on this Mac, without asking', async () => {
    const root = await folder('latch-preset-')
    const path = await program(join(root, 'bin'), 'goose', root)
    const dataDir = join(root, 'data')
    const first = await presetHost(() => [join(root, 'bin')], dataDir)
    await first.desktop.json('agents', { body: GOOSE })
    await first.t.close()
    const file = join(dataDir, 'settings.json')
    const settings = JSON.parse(await readFile(file, 'utf8'))
    for (const agent of settings.agents) delete agent.confirmedCommand
    await writeFile(file, JSON.stringify(settings))
    const { t, desktop, browser, asked } = await presetHost(() => [join(root, 'bin')], dataDir)
    expect((await startOn(t, browser, 'goose')).result).toMatchObject({ error: 'harness-unconfirmed' })
    expect((await startOn(t, desktop, 'goose')).result.sessionId).toEqual(expect.any(String))
    expect(t.presence.requests).toHaveLength(asked)
    expect(JSON.parse(await readFile(file, 'utf8')).agents[0].confirmedCommand).toBe(path)
    expect((await audit(t)).filter(item => item.action === 'agent.defined').at(-1)).toMatchObject({ stepup: 'preset' })
  })

  it('removes at start the definition pi saved for its old adapter, and keeps a command of the person’s own', async () => {
    const root = await folder('latch-preset-')
    await program(join(root, 'bin'), 'goose', root)
    const adapter = await program(join(root, 'bin'), 'pi-acp', root)
    const dataDir = join(root, 'data')
    const first = await presetHost(() => [join(root, 'bin')], dataDir)
    await first.desktop.json('agents', { body: GOOSE })
    await first.t.close()
    // As a Host from before pi ran its own program left it: the pi preset bound to the adapter, nothing else set.
    const file = join(dataDir, 'settings.json')
    const settings = JSON.parse(await readFile(file, 'utf8'))
    const goose = settings.agents[0] as AgentRecord
    const stale = { ...goose, id: 'pi', name: 'pi', presetId: 'pi', command: adapter, args: [], env: {}, confirmedCommand: adapter }
    const own = { ...stale, id: 'pi-mine', name: 'my pi', args: ['--mine'] }
    settings.agents = [goose, stale, own]
    await writeFile(file, JSON.stringify(settings))
    const { t } = await presetHost(() => [join(root, 'bin')], dataDir)
    const ids = () => readFile(file, 'utf8').then(text => (JSON.parse(text).agents as AgentRecord[]).map(agent => agent.id))
    // The adapter does not answer pi's own protocol: its definition is gone before anything could start it.
    expect(await ids()).toEqual(['goose', 'pi-mine'])
    expect((await audit(t)).filter(item => item.action === 'agent.deleted')).toMatchObject([{ detail: { agentId: 'pi' } }])
    // Nothing was bound in its place.
    expect(JSON.parse(await readFile(file, 'utf8')).agents.some((agent: AgentRecord) => agent.presetId === 'pi' && agent.id === 'pi')).toBe(
      false,
    )
  })

  it("takes the preset's adapter as the preset too", async () => {
    const root = await folder('latch-preset-')
    const path = await program(join(root, 'bin'), 'codex-acp', root)
    const { t, desktop, asked } = await presetHost(() => [join(root, 'bin')])
    const saved = await desktop.json<{ agent: AgentSettings }>('agents', {
      body: { id: 'codex', name: 'Codex', presetId: 'codex', command: 'codex-acp', args: [], env: {} },
    })
    expect(saved.agent).toMatchObject({ command: 'codex-acp' })
    expect(t.presence.requests).toHaveLength(asked)
    const record = JSON.parse(await readFile(join(t.dataDir, 'settings.json'), 'utf8')).agents[0] as AgentRecord
    expect(record.confirmedCommand).toBe(path)
  })

  it('asks for a preset found only in the extra install directories, naming the path', async () => {
    const root = await folder('latch-preset-')
    const extra = await program(join(root, 'extra'), 'goose', root)
    const { t, desktop } = await presetHost(
      () => [join(root, 'path'), join(root, 'extra')],
      undefined,
      () => [join(root, 'path')],
    )
    const response = await desktop.request('agents', { body: GOOSE })
    expect(await body(response)).toMatchObject({ error: 'stepup-required', confirmation: { action: 'harness.command.apply' } })
    expect(t.presence.requests.at(-1)?.preview.lines).toContainEqual({ label: '命令', value: extra })
  })

  it('remembers the bound path after the definition is removed: re-adding it where another program now shadows it asks', async () => {
    const root = await folder('latch-preset-')
    const later = join(root, 'later')
    const earlier = join(root, 'earlier')
    await program(later, 'goose', root)
    let directories = [later]
    const { t, desktop, browser } = await presetHost(() => directories)
    await desktop.json('agents', { body: GOOSE })
    // Removed from another device, which needs only admin.
    expect((await browser.request('agents/goose', { method: 'DELETE' })).status).toBe(200)
    const planted = await program(earlier, 'goose', root)
    directories = [earlier, later]
    forgetCommandLookups()
    const before = t.presence.requests.length
    const again = await desktop.request('agents', { body: GOOSE })
    expect(await body(again)).toMatchObject({ error: 'stepup-required', confirmation: { action: 'harness.command.apply' } })
    expect(t.presence.requests).toHaveLength(before + 1)
    expect(t.presence.requests.at(-1)?.preview.lines).toContainEqual({ label: '命令', value: planted })
    // Back where it was bound, nothing asks.
    directories = [later]
    forgetCommandLookups()
    expect((await desktop.request('agents', { body: GOOSE })).status).toBe(201)
    expect(t.presence.requests).toHaveLength(before + 1)
  })

  it('keeps the pin of a definition saved before pins were kept, once it is removed', async () => {
    const root = await folder('latch-preset-')
    const later = join(root, 'later')
    const earlier = join(root, 'earlier')
    await program(later, 'goose', root)
    let directories = [later]
    const dataDir = join(root, 'data')
    const first = await presetHost(() => directories, dataDir)
    await first.desktop.json('agents', { body: GOOSE })
    await first.t.close()
    // As written by a Host from before: the definition holds its path, and nothing else does.
    const file = join(dataDir, 'settings.json')
    const settings = JSON.parse(await readFile(file, 'utf8'))
    delete settings.presetBindings
    expect(settings.agents[0].confirmedCommand).toBe(join(later, 'goose'))
    await writeFile(file, JSON.stringify(settings))
    const { t, desktop, browser } = await presetHost(() => directories, dataDir)
    expect((await browser.request('agents/goose', { method: 'DELETE' })).status).toBe(200)
    const planted = await program(earlier, 'goose', root)
    directories = [earlier, later]
    forgetCommandLookups()
    const again = await desktop.request('agents', { body: GOOSE })
    expect(await body(again)).toMatchObject({ error: 'stepup-required', confirmation: { action: 'harness.command.apply' } })
    expect(t.presence.requests.at(-1)?.preview.lines).toContainEqual({ label: '命令', value: planted })
  })

  it('asks for a second definition of a preset when its command now finds another program than the first one', async () => {
    const root = await folder('latch-preset-')
    const later = join(root, 'later')
    const earlier = join(root, 'earlier')
    await program(later, 'goose', root)
    let directories = [later]
    const dataDir = join(root, 'data')
    const first = await presetHost(() => directories, dataDir)
    await first.desktop.json('agents', { body: GOOSE })
    await first.t.close()
    const file = join(dataDir, 'settings.json')
    const settings = JSON.parse(await readFile(file, 'utf8'))
    delete settings.presetBindings
    await writeFile(file, JSON.stringify(settings))
    const { desktop } = await presetHost(() => directories, dataDir)
    await program(earlier, 'goose', root)
    directories = [earlier, later]
    forgetCommandLookups()
    const second = await desktop.request('agents', { body: { ...GOOSE, id: 'goose-2', name: 'Goose 2' } })
    expect(await body(second)).toMatchObject({ error: 'stepup-required', confirmation: { action: 'harness.command.apply' } })
  })

  it('lists its definition with the values the Host saved', async () => {
    const root = await folder('latch-preset-')
    await program(join(root, 'bin'), 'goose', root)
    const { desktop } = await presetHost(() => [join(root, 'bin')])
    const saved = await desktop.json<{ agent: AgentSettings }>('agents', { body: GOOSE })
    expect(saved.agent).toMatchObject({ id: 'goose', command: 'goose', args: ['acp'] })
  })

  it.each(['saved', 'removed'])('requires an audit before migrating the fnm pin of a %s preset', async state => {
    const root = await folder('latch-fnm-pin-')
    const dataDir = join(root, 'data')
    const shell = join(root, 'fnm_multishells', 'legacy')
    const install = join(root, 'installation')
    const before = await program(join(shell, 'bin'), 'goose', root)
    const first = await presetHost(() => [join(shell, 'bin')], dataDir)
    await first.desktop.json('agents', { body: GOOSE })
    if (state === 'removed') await first.desktop.json('agents/goose', { method: 'DELETE' })
    await first.t.close()
    await rename(shell, install)
    await symlink(install, shell, 'dir')

    const settings = async () => JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8'))
    const append = AuditLog.prototype.append
    const fail = vi.spyOn(AuditLog.prototype, 'append').mockImplementation(async function (this: AuditLog, event) {
      if (event.action === 'agent.defined') throw new Error('audit unavailable')
      return append.call(this, event)
    })
    try {
      const blocked = await presetHost(() => [join(install, 'bin')], dataDir)
      expect((await settings()).presetBindings).toContainEqual({ presetId: 'goose', command: 'goose', path: before })
      if (state === 'saved') expect((await settings()).agents[0].confirmedCommand).toBe(before)
      await blocked.t.close()
    } finally {
      fail.mockRestore()
    }

    const restored = await presetHost(() => [join(install, 'bin')], dataDir)
    expect((await settings()).presetBindings).toContainEqual({ presetId: 'goose', command: 'goose', path: join(install, 'bin', 'goose') })
    expect((await audit(restored.t)).filter(entry => entry.action === 'agent.defined' && entry.detail.agentId === 'goose')).toMatchObject([
      { detail: { created: true } },
      { detail: { created: false } },
    ])
    if (state === 'removed') expect((await settings()).agents).toEqual([])
  })

  it('migrates a saved fnm_multishells confirmation to the same target across Host restarts and keeps existing sessions working, failing closed on another target', async () => {
    const root = await folder('latch-fnm-preset-')
    const dataDir = join(root, 'data')
    const workspaceRoot = join(root, 'workspace')
    await mkdir(workspaceRoot, { recursive: true })
    const installA = join(root, 'fnm', 'node-versions', 'v24.22.1', 'installation')
    const installB = join(root, 'fnm', 'node-versions', 'v22.20.0', 'installation')
    const gooseProgram = async (bin: string, stateRoot: string) => {
      await mkdir(bin, { recursive: true })
      const path = join(bin, 'goose')
      await writeFile(
        path,
        [
          '#!/bin/sh',
          `export FAKE_ACP_STATE='${join(stateRoot, 'goose-state.json')}'`,
          'export FAKE_ACP_CAPS=resume FAKE_ACP_CONFIG=options FAKE_ACP_MODES=chat,approve,smart_approve,auto FAKE_ACP_INITIAL_MODE=approve',
          `exec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"`,
        ].join('\n'),
        { mode: 0o755 },
      )
      return path
    }
    const stableGoose = await gooseProgram(join(installA, 'bin'), root)
    await gooseProgram(join(installB, 'bin'), join(root, 'other'))

    const multishells = join(root, 'state', 'fnm_multishells')
    await mkdir(multishells, { recursive: true })
    const shell1 = join(multishells, '58560_1797516162135')
    const shell2 = join(multishells, '32606_1798209186959')
    const shell3 = join(multishells, '99999_1799000000000')
    // Start `shell1` as a real directory first so `first` writes the exact pre-fix settings and session launchHash
    // holding `…/fnm_multishells/58560_…/bin/goose`, then replace `shell1` with the fnm directory symlink to `installA`.
    await gooseProgram(join(shell1, 'bin'), root)
    await symlink(installA, shell2, 'dir')
    await symlink(installB, shell3, 'dir')

    const first = await presetHost(() => [join(shell1, 'bin')], dataDir, undefined, workspaceRoot)
    await first.desktop.json('agents', { body: GOOSE })
    const created = await startOn(first.t, first.desktop, 'goose', 'echo first-turn')
    expect(created.response.status).toBe(201)
    const sessionId = created.result.sessionId!
    const createdLater = await startOn(first.t, first.desktop, 'goose', 'echo kept-turn')
    expect(createdLater.response.status).toBe(201)
    const laterSessionId = createdLater.result.sessionId!
    await expect.poll(async () => (await first.t.host.bridge.detail(sessionId)).summary.status, { timeout: 10_000 }).toBe('idle')
    await expect.poll(async () => (await first.t.host.bridge.detail(laterSessionId)).summary.status, { timeout: 10_000 }).toBe('idle')
    await first.t.close()
    await rm(shell1, { recursive: true, force: true })
    await symlink(installA, shell1, 'dir')

    const settingsFile = join(dataDir, 'settings.json')
    const legacyConfirmed = join(shell1, 'bin', 'goose')
    const beforeSettings = JSON.parse(await readFile(settingsFile, 'utf8'))
    expect(beforeSettings.agents[0].confirmedCommand).toBe(legacyConfirmed)
    expect(beforeSettings.presetBindings).toContainEqual({ presetId: 'goose', command: 'goose', path: legacyConfirmed })

    // Next Host start runs under a new fnm multishell (`shell2`) pointing to the same Node installation (`installA`).
    vi.stubEnv('PATH', `${join(shell2, 'bin')}:/usr/bin:/bin`)
    const pathDirs = () => personPathDirectories().filter(entry => entry.startsWith(`${root}/`))
    const second = await presetHost(pathDirs, dataDir, pathDirs, workspaceRoot)
    expect(await harnessOn(second.desktop, 'goose')).toMatchObject({ id: 'goose', status: 'ready' })
    expect(second.t.presence.requests).toHaveLength(second.asked)

    const migratedSettings = JSON.parse(await readFile(settingsFile, 'utf8'))
    expect(migratedSettings.agents[0].confirmedCommand).toBe(stableGoose)
    expect(migratedSettings.agents[0].migratedFrom).toEqual({
      command: 'goose',
      args: ['acp'],
      confirmedCommand: legacyConfirmed,
    })
    expect(migratedSettings.presetBindings).toContainEqual({ presetId: 'goose', command: 'goose', path: stableGoose })
    expect((await audit(second.t)).filter(entry => entry.action === 'agent.defined').at(-1)).toMatchObject({
      action: 'agent.defined',
      detail: { agentId: 'goose', created: false },
    })

    // The session created before migration continues without a definition-changed refusal.
    const followup = await second.desktop.request(`tasks/${sessionId}/prompt`, {
      body: { prompt: 'echo second-turn', requestId: randomUUID() },
    })
    expect(followup.status).toBe(200)
    await expect
      .poll(
        async () =>
          (await second.t.host.bridge.detail(sessionId)).messages.some(msg => msg.role === 'assistant' && msg.text.includes('second-turn')),
        { timeout: 10_000 },
      )
      .toBe(true)
    await second.t.close()

    // Even after fnm cleans up old multishells, future restarts stay ready without re-migrating or asking, and a
    // pre-migration session resumed for the first time after cleanup still carries its launch fingerprint forward.
    await rm(shell1, { recursive: true, force: true })
    await rm(shell2, { recursive: true, force: true })
    const shell2b = join(multishells, '44444_1798500000000')
    await symlink(installA, shell2b, 'dir')
    vi.stubEnv('PATH', `${join(shell2b, 'bin')}:/usr/bin:/bin`)
    const third = await presetHost(pathDirs, dataDir, pathDirs, workspaceRoot)
    expect(await harnessOn(third.desktop, 'goose')).toMatchObject({ id: 'goose', status: 'ready' })
    const afterCleanup = await third.desktop.request(`tasks/${laterSessionId}/prompt`, {
      body: { prompt: 'echo third-turn', requestId: randomUUID() },
    })
    expect(afterCleanup.status).toBe(200)
    await expect
      .poll(
        async () =>
          (await third.t.host.bridge.detail(laterSessionId)).messages.some(
            msg => msg.role === 'assistant' && msg.text.includes('third-turn'),
          ),
        { timeout: 10_000 },
      )
      .toBe(true)
    await third.t.close()

    // Fail-closed check: if a legacy fnm_multishells confirmation pointed to installA (`v24`) while PATH now resolves
    // to installB (`v22`), startup refuses silent migration and marks the Harness `moved`.
    const mismatchDir = join(root, 'data-mismatch')
    const shellA = join(multishells, '55555_installA')
    await program(join(shellA, 'bin'), 'goose', root)
    const seedMismatch = await presetHost(() => [join(shellA, 'bin')], mismatchDir)
    await seedMismatch.desktop.json('agents', { body: GOOSE })
    await seedMismatch.t.close()
    await rm(shellA, { recursive: true, force: true })
    await symlink(installA, shellA, 'dir')

    vi.stubEnv('PATH', `${join(shell3, 'bin')}:/usr/bin:/bin`)
    const mismatched = await presetHost(pathDirs, mismatchDir, pathDirs)
    expect(await harnessOn(mismatched.desktop, 'goose')).toMatchObject({
      id: 'goose',
      status: 'unavailable',
      statusReason: 'moved',
    })
    const untouchedSettings = JSON.parse(await readFile(join(mismatchDir, 'settings.json'), 'utf8'))
    expect(untouchedSettings.agents[0].confirmedCommand).toBe(join(shellA, 'bin', 'goose'))
  })
})

describe("a preset model service's key", () => {
  it('waits while a full-access session runs or waits, and an address away from the preset still asks', async () => {
    const root = await folder('latch-preset-')
    const { t, desktop, browser } = await presetHost(() => [])
    await desktop.confirmedJson('agents', {
      body: {
        id: 'fake',
        name: 'Fake agent',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_STATE: join(root, 'state.json') },
      },
    })
    const deepseek = {
      name: 'DeepSeek',
      kind: 'openai-compatible',
      presetId: 'deepseek',
      models: ['deepseek-chat'],
      defaultModel: 'deepseek-chat',
    }
    const preset = { ...deepseek, baseURL: 'https://api.deepseek.com/v1', apiKey: 'sk-preset' }
    // Off this Mac no key at all, preset or not.
    expect(await body(await browser.request('providers', { body: preset }))).toMatchObject({ error: 'scope-required', required: 'secrets' })
    for (const baseURL of ['https://api.deepseek.com.example.net/v1', 'http://api.deepseek.com/v1', 'https://api.deepseek.com:8443/v1']) {
      const response = await desktop.request('providers', { body: { ...preset, id: `other-${t.presence.requests.length}`, baseURL } })
      expect
        .soft(await body(response), baseURL)
        .toMatchObject({ error: 'stepup-required', confirmation: { action: 'provider.confirm-origin' } })
    }
    const started = await desktop.confirmedJson<{ sessionId: string }>('tasks', {
      body: { prompt: 'delegate stop', requestId: randomUUID(), mode: 'agent', harnessId: 'fake' },
    })
    await expect
      .poll(() => t.host.bridge.approvals().filter(item => item.sessionId === started.sessionId).length, { timeout: 10_000 })
      .toBe(1)
    // During active L3, a preset key steps up to Touch ID (with active-L3 warning) instead of returning 409 presence-blocked.
    const stepped = await desktop.request('providers', { body: preset })
    expect(stepped.status).toBe(403)
    expect(await body(stepped)).toMatchObject({ error: 'stepup-required', confirmation: { action: 'provider.confirm-origin' } })
    expect(t.presence.requests.at(-1)?.preview.warnings).toContain(
      '当前有 1 个完全访问会话正在运行或等待审批，请确认这项操作由你本人发起。',
    )
    expect((await audit(t)).some(item => item.action === 'provider.secret.set')).toBe(false)
    await desktop.json(`tasks/${started.sessionId}/cancel`, { method: 'POST', body: {} })
    await expect
      .poll(async () => (await t.host.bridge.detail(started.sessionId)).summary.status, { timeout: 10_000 })
      .not.toMatch(/running|waiting/u)
    const saved = await desktop.request('providers', { body: preset })
    expect(saved.status).toBe(201)
    expect(JSON.stringify(await body(saved))).not.toContain('sk-preset')
  })
})
