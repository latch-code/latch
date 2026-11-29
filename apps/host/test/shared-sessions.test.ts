// Adding a Codex or Claude account that keeps the default account's session history, or its own. Every default home
// here is a temporary directory named by HOME, CODEX_HOME, CODEX_SQLITE_HOME and CLAUDE_CONFIG_DIR; nothing reads a
// person's own Codex or Claude home.
import { randomUUID } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentPresetSettings, AgentRecord, AgentSettings, ConfirmationTicket, HarnessInfo } from '@latch-code/protocol'
import { FAKE_CODEX_APP_SERVER } from '@latch-code/testkit'
import { buildHomeHelper } from '../scripts/build-home.ts'
import { latchCodeRoot } from '../src/paths.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllEnvs()
})

type HostOptions = NonNullable<Parameters<typeof startTestHost>[0]>

async function computer(options: Partial<HostOptions> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-shared-sessions-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const codexHome = join(home, '.codex')
  const claudeHome = join(home, '.claude')
  const bin = join(root, 'bin')
  for (const directory of [home, bin]) await mkdir(directory)
  vi.stubEnv('HOME', home)
  vi.stubEnv('CODEX_HOME', codexHome)
  vi.stubEnv('CODEX_SQLITE_HOME', codexHome)
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome)
  const command = join(bin, 'codex')
  await writeFile(
    command,
    `#!/bin/sh\nexport FAKE_CODEX_STATE='${join(root, 'threads.json')}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
  )
  await chmod(command, 0o755)
  const dataDir = join(home, '.latch', 'host')
  const base = join(root, 'base')
  await mkdir(base)
  const t = await startTestHost({
    demo: false,
    dataDir,
    accountHomeBase: base,
    workspaceRoot: join(home, 'workspace'),
    commandDirectories: () => [bin],
    loginPrograms: (name: string) => (name === 'codex' ? command : undefined),
    detectPreset: (preset: { id: string }) => (preset.id === 'codex' ? { found: true, path: command } : { found: false }),
    ...options,
  })
  cleanups.push(() => t.close())
  const desktop = await t.enroll({ listener: 'unix' })
  return { root, home, codexHome, claudeHome, t, desktop, homes: join(base, 'harness-accounts', 'helpers') }
}

const CODEX = { presetId: 'codex', command: 'codex', args: [], env: {}, enabled: true }
const CLAUDE = { presetId: 'claude-agent', command: 'claude-agent-acp', args: [], env: {}, enabled: false }

async function body<T = Record<string, unknown>>(response: Response): Promise<T> {
  const text = await response.text()
  return (text ? JSON.parse(text) : undefined) as T
}

async function record(t: TestHost, id: string): Promise<AgentRecord> {
  return JSON.parse(await readFile(join(t.dataDir, 'settings.json'), 'utf8')).agents.find((agent: AgentRecord) => agent.id === id)
}

async function defined(t: TestHost): Promise<Array<Record<string, unknown>>> {
  return (await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
    .filter(entry => entry.action === 'agent.defined')
    .map(entry => entry.detail)
}

/** Each entry of `directory`, as a link target or the kind of a real entry. */
async function layout(directory: string): Promise<Record<string, string>> {
  const entries: Record<string, string> = {}
  for (const name of (await readdir(directory)).sort()) {
    const info = await lstat(join(directory, name))
    entries[name] = info.isSymbolicLink() ? await readlink(join(directory, name)) : info.isDirectory() ? 'dir' : 'file'
  }
  return entries
}

const sessionRow = (t: TestHost) => t.presence.requests.at(-1)?.preview.lines.find(line => line.label === '会话记录')

describe('adding a Codex account', () => {
  it('requires the explicit choice for Codex and Claude accounts only', async () => {
    const { desktop } = await computer()
    const folder = await mkdtemp(join(tmpdir(), 'latch-account-choice-'))
    cleanups.push(() => rm(folder, { recursive: true, force: true }))
    for (const input of [
      { ...CODEX, name: 'Codex · Work', managedAccount: randomUUID() },
      { ...CLAUDE, name: 'Claude · Work', managedAccount: randomUUID() },
      { ...CODEX, name: 'Codex · Work', accountDirectory: folder },
      { ...CLAUDE, name: 'Claude · Work', accountDirectory: folder },
    ])
      expect(await body(await desktop.request('agents', { body: input }))).toMatchObject({ error: 'agent-account-sessions' })
    const goose = { presetId: 'goose', command: 'goose', args: ['acp'], env: {}, name: 'Goose · Work', accountDirectory: folder }
    expect(await body(await desktop.request('agents', { body: { ...goose, sessions: 'separate' } }))).toMatchObject({
      error: 'agent-account-sessions',
    })
    expect(
      await body(await desktop.request('agents', { body: { ...CODEX, id: 'codex', name: 'Codex', sessions: 'shared' } })),
    ).toMatchObject({
      error: 'agent-account-sessions',
    })
  })

  it('prepares a shared account with exactly the history links, confirmed and audited, in the default account’s store', async () => {
    const { codexHome, t, desktop } = await computer()
    await mkdir(join(codexHome, 'generated_images'), { recursive: true })
    await writeFile(join(codexHome, 'config.toml'), 'model = "fixture"\n')
    await writeFile(join(codexHome, 'auth.json'), '{}')
    await writeFile(join(codexHome, 'state_5.sqlite'), '')
    const input = { ...CODEX, name: 'Codex · Work', managedAccount: randomUUID(), sessions: 'shared' }
    const { agent } = await desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: input })
    expect(agent).toMatchObject({ account: true, sharedSessions: true })
    expect(sessionRow(t)).toEqual({ label: '会话记录', value: '与默认 Codex 共用' })
    const saved = await record(t, agent.id)
    expect(saved.sharedSessions).toEqual({ home: codexHome })
    expect(await layout(saved.accountDirectory!)).toEqual({
      archived_sessions: join(codexHome, 'archived_sessions'),
      'config.toml': join(codexHome, 'config.toml'),
      generated_images: join(codexHome, 'generated_images'),
      'session_index.jsonl': join(codexHome, 'session_index.jsonl'),
      'session_index.jsonl.lock': join(codexHome, 'session_index.jsonl.lock'),
      sessions: join(codexHome, 'sessions'),
      'thread-writer-locks': join(codexHome, 'thread-writer-locks'),
    })
    // The store directories Codex itself would make are made in the default home; nothing else there changes.
    expect(await layout(codexHome)).toEqual({
      archived_sessions: 'dir',
      'auth.json': 'file',
      'config.toml': 'file',
      generated_images: 'dir',
      sessions: 'dir',
      'state_5.sqlite': 'file',
      'thread-writer-locks': 'dir',
    })
    expect((await defined(t)).at(-1)).toMatchObject({ agentId: agent.id, created: true, sharedSessions: true })

    const plain = await desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: { ...CODEX, id: 'codex', name: 'Codex' } })
    const harnesses = (await desktop.json<{ catalog: { harnesses: HarnessInfo[] } }>('snapshot')).catalog.harnesses
    const store = (id: string) => harnesses.find(item => item.id === id)?.sessionStore
    expect(store(agent.id)).toMatch(/^[0-9a-f]{16}$/u)
    expect(store(agent.id)).toBe(store(plain.agent.id))
    expect(JSON.stringify(harnesses)).not.toContain(codexHome)
  })

  it('prepares a separate account with no links and no shared row', async () => {
    const { codexHome, t, desktop } = await computer()
    await mkdir(codexHome)
    const input = { ...CODEX, name: 'Codex · Personal', managedAccount: randomUUID(), sessions: 'separate' }
    const { agent } = await desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: input })
    expect(agent).not.toHaveProperty('sharedSessions')
    expect(sessionRow(t)).toBeUndefined()
    const saved = await record(t, agent.id)
    expect(saved).not.toHaveProperty('sharedSessions')
    expect(await readdir(saved.accountDirectory!)).toEqual([])
    expect(await readdir(codexHome)).toEqual([])
    expect((await defined(t)).at(-1)).toMatchObject({ agentId: agent.id, sharedSessions: false })
    // Where to sign in with the CLI itself: on this Mac's own page, and to no other device.
    const listed = (await desktop.json<{ agents: AgentSettings[] }>('agents')).agents.find(item => item.id === agent.id)
    expect(listed?.accountPath).toBe(saved.accountDirectory)
    const browser = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run', 'admin'] })
    const remote = (await browser.json<{ agents: AgentSettings[] }>('agents')).agents.find(item => item.id === agent.id)
    expect(remote).toBeDefined()
    expect(remote).not.toHaveProperty('accountPath')

    // The default login's folder too, found or saved, so settings can tell the accounts apart: here only.
    type Listing = { agents: AgentSettings[]; presets: AgentPresetSettings[] }
    const codexPreset = (listing: Listing) => listing.presets.find(item => item.id === 'codex')
    expect(codexPreset(await desktop.json<Listing>('agents'))?.accountPath).toBe(codexHome)
    expect(codexPreset(await browser.json<Listing>('agents'))).not.toHaveProperty('accountPath')
    await desktop.confirmedJson('agents', { body: { ...CODEX, id: 'codex', name: 'Codex' } })
    const savedDefault = (listing: Listing) => listing.agents.find(item => item.id === 'codex')
    expect(savedDefault(await desktop.json<Listing>('agents'))?.accountPath).toBe(codexHome)
    expect(savedDefault(await browser.json<Listing>('agents'))).not.toHaveProperty('accountPath')
  })

  it('refuses to share without a default home, before any folder is made', async () => {
    const { codexHome, desktop, homes } = await computer()
    const input = { ...CODEX, name: 'Codex · Work', managedAccount: randomUUID(), sessions: 'shared' }
    expect(await body(await desktop.request('agents', { body: input }))).toMatchObject({
      error: 'agent-account-shared-unavailable',
    })
    await expect(lstat(homes)).rejects.toMatchObject({ code: 'ENOENT' })
    // Once the default home is there, the same request makes the folder with its links.
    await mkdir(join(codexHome, 'sessions'), { recursive: true })
    const { agent } = await desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: input })
    expect(agent).toMatchObject({ sharedSessions: true })
    const [folder] = await readdir(homes)
    expect(await readlink(join(homes, folder!, 'sessions'))).toBe(join(codexHome, 'sessions'))
  })

  it('binds a folder laid out like a second Codex home that links its history to the default, adding the missing links', async () => {
    const { home, codexHome, t, desktop } = await computer()
    for (const name of ['sessions', 'archived_sessions', 'generated_images']) await mkdir(join(codexHome, name), { recursive: true })
    await writeFile(join(codexHome, 'config.toml'), '')
    await writeFile(join(codexHome, 'session_index.jsonl'), '')
    await writeFile(join(join(codexHome, 'sessions'), 'rollout.jsonl'), 'default history')
    const second = join(home, '.codex-second')
    await mkdir(join(second, 'log'), { recursive: true })
    for (const name of ['auth.json', 'models_cache.json', 'state_5.sqlite', 'installation_id']) await writeFile(join(second, name), '')
    for (const name of ['sessions', 'archived_sessions', 'session_index.jsonl', 'config.toml'])
      await symlink(join(codexHome, name), join(second, name))
    const input = { ...CODEX, name: 'Codex · Second', accountDirectory: second, sessions: 'shared' }
    const { agent } = await desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: input })
    expect(agent).toMatchObject({ sharedSessions: true })
    expect(sessionRow(t)).toEqual({ label: '会话记录', value: '与默认 Codex 共用' })
    expect((await record(t, agent.id)).sharedSessions).toEqual({ home: codexHome })
    expect(await layout(second)).toMatchObject({
      'auth.json': 'file',
      log: 'dir',
      sessions: join(codexHome, 'sessions'),
      generated_images: join(codexHome, 'generated_images'),
      'session_index.jsonl.lock': join(codexHome, 'session_index.jsonl.lock'),
    })
    expect(await readFile(join(second, 'sessions', 'rollout.jsonl'), 'utf8')).toBe('default history')
  })

  it('refuses a folder with its own history as shared, a shared one as separate, and a private entry that is a link', async () => {
    const { root, home, codexHome, t, desktop } = await computer()
    await mkdir(join(codexHome, 'sessions'), { recursive: true })
    const own = join(home, 'codex-own')
    await mkdir(join(own, 'sessions'), { recursive: true })
    const add = (accountDirectory: string, sessions: string) =>
      desktop.request('agents', { body: { ...CODEX, name: 'Codex · Other', accountDirectory, sessions } })
    expect(await body(await add(own, 'shared'))).toMatchObject({ error: 'agent-account-own-history' })
    const linked = join(home, 'codex-linked')
    await mkdir(linked)
    await symlink(join(codexHome, 'sessions'), join(linked, 'sessions'))
    expect(await body(await add(linked, 'separate'))).toMatchObject({ error: 'agent-account-shared-history' })
    const elsewhere = join(root, 'elsewhere')
    await mkdir(join(elsewhere, 'sessions'), { recursive: true })
    const stray = join(home, 'codex-stray')
    await mkdir(stray)
    await symlink(join(elsewhere, 'sessions'), join(stray, 'sessions'))
    expect(await body(await add(stray, 'shared'))).toMatchObject({ error: 'agent-account-shared-link' })
    const login = join(home, 'codex-login')
    await mkdir(login)
    await writeFile(join(elsewhere, 'auth.json'), '{}')
    await symlink(join(elsewhere, 'auth.json'), join(login, 'auth.json'))
    expect(await body(await add(login, 'shared'))).toMatchObject({ error: 'agent-account-shared-link' })
    expect(t.presence.requests).toEqual([])
    // Separate keeps what the folder links elsewhere, such as a config kept with dotfiles.
    const dotfiles = join(home, 'codex-dotfiles')
    await mkdir(dotfiles)
    await writeFile(join(elsewhere, 'config.toml'), '')
    await symlink(join(elsewhere, 'config.toml'), join(dotfiles, 'config.toml'))
    for (const folder of [own, login, dotfiles]) expect((await add(folder, 'separate')).status).toBe(403)
  })

  it('records a separate thread database home when Codex keeps it apart from the default home', async () => {
    const { root, codexHome, t, desktop } = await computer()
    const sqliteHome = join(root, 'codex-sqlite')
    for (const directory of [codexHome, sqliteHome]) await mkdir(directory)
    vi.stubEnv('CODEX_SQLITE_HOME', sqliteHome)
    const input = { ...CODEX, name: 'Codex · Work', managedAccount: randomUUID(), sessions: 'shared' }
    const { agent } = await desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: input })
    expect((await record(t, agent.id)).sharedSessions).toEqual({ home: codexHome, sqliteHome })
  })

  it('binds the choice to the confirmation: an approval for shared does not save a separate account', async () => {
    const { home, codexHome, t, desktop } = await computer()
    await mkdir(codexHome)
    const folder = join(home, 'codex-b')
    await mkdir(folder)
    const input = { ...CODEX, name: 'Codex · B', accountDirectory: folder, sessions: 'shared' }
    const { confirmation } = await body<{ confirmation: ConfirmationTicket }>(await desktop.request('agents', { body: input }))
    await expect
      .poll(async () => (await desktop.json<{ confirmation: ConfirmationTicket }>(`confirmations/${confirmation.id}`)).confirmation.status)
      .toBe('approved')
    const other = await desktop.request('agents', { body: { ...input, sessions: 'separate' }, confirmation: confirmation.id })
    expect(await body(other)).toMatchObject({ error: 'confirmation-mismatch' })
    expect(await readdir(folder)).toEqual([])
    expect((await defined(t)).filter(detail => detail.created)).toEqual([])
  })
})

describe('adding a Claude account', () => {
  it('prepares a shared directory with its history links, and a separate one without', async () => {
    const { claudeHome, t, desktop } = await computer()
    await mkdir(join(claudeHome, 'todos'), { recursive: true })
    await writeFile(join(claudeHome, '.credentials.json'), '{}')
    // Latch makes Claude's folder too, though it opens no login there: the person signs in with the official CLI.
    const shared = { ...CLAUDE, name: 'Claude · Work', managedAccount: randomUUID(), sessions: 'shared' }
    const { agent } = await desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: shared })
    expect(agent).toMatchObject({ account: true, presetId: 'claude-agent', sharedSessions: true })
    expect(sessionRow(t)).toEqual({ label: '会话记录', value: '与默认 Claude 共用' })
    const saved = await record(t, agent.id)
    const directory = saved.accountDirectory!
    expect(saved).toMatchObject({ sharedSessions: { home: claudeHome } })
    expect(saved.accountHome).toBeDefined()
    expect(await layout(directory)).toEqual({ projects: join(claudeHome, 'projects'), todos: join(claudeHome, 'todos') })
    expect(await layout(claudeHome)).toEqual({ '.credentials.json': 'file', projects: 'dir', todos: 'dir' })

    const separate = { ...CLAUDE, name: 'Claude · Personal', managedAccount: randomUUID(), sessions: 'separate' }
    const other = (await desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: separate })).agent
    expect(other).not.toHaveProperty('sharedSessions')
    expect(await readdir((await record(t, other.id)).accountDirectory!)).toEqual([])
  })

  it('binds an existing Claude folder that links its history to the default directory', async () => {
    const { home, claudeHome, t, desktop } = await computer()
    for (const name of ['projects', 'todos', 'plans']) await mkdir(join(claudeHome, name), { recursive: true })
    const second = join(home, '.claude-b')
    await mkdir(join(second, 'sessions'), { recursive: true })
    await writeFile(join(second, '.claude.json'), '{}')
    await symlink(join(claudeHome, 'projects'), join(second, 'projects'))
    const input = { ...CLAUDE, name: 'Claude · B', accountDirectory: second, sessions: 'shared' }
    const { agent } = await desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: input })
    expect((await record(t, agent.id)).sharedSessions).toEqual({ home: claudeHome })
    expect(await layout(second)).toEqual({
      '.claude.json': 'file',
      plans: join(claudeHome, 'plans'),
      projects: join(claudeHome, 'projects'),
      sessions: 'dir',
      todos: join(claudeHome, 'todos'),
    })
  })

  it('refuses to share when the default Claude directory is missing', async () => {
    const { desktop } = await computer()
    const input = { ...CLAUDE, name: 'Claude · Work', managedAccount: randomUUID(), sessions: 'shared' }
    expect(await body(await desktop.request('agents', { body: input }))).toMatchObject({
      error: 'agent-account-shared-unavailable',
    })
  })
})

describe.skipIf(process.platform !== 'darwin')('removing a shared Codex account Latch made the folder for', () => {
  let compiled: string
  let binary: string
  beforeAll(async () => {
    compiled = await mkdtemp(join(tmpdir(), 'latch-home-build-'))
    await mkdir(join(compiled, 'native/macos'), { recursive: true })
    await copyFile(join(latchCodeRoot(), 'native/macos/LatchHome.swift'), join(compiled, 'native/macos/LatchHome.swift'))
    binary = (await buildHomeHelper(compiled))!
  }, 180_000)
  afterAll(async () => {
    await rm(compiled, { recursive: true, force: true })
  })

  it('deletes only its own login and the links, never the default history they point to', async () => {
    const { codexHome, t, desktop, homes } = await computer({ homeHelper: binary })
    await mkdir(join(codexHome, 'sessions'), { recursive: true })
    await writeFile(join(codexHome, 'sessions', 'rollout.jsonl'), 'default history')
    await writeFile(join(codexHome, 'config.toml'), 'model = "fixture"\n')
    const input = { ...CODEX, enabled: false, name: 'Codex · Work', managedAccount: randomUUID(), sessions: 'shared' }
    const { agent } = await desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: input })
    const directory = (await record(t, agent.id)).accountDirectory!
    expect(dirname(directory)).toBe(homes)
    // The account's own login, beside the links into the default home.
    await writeFile(join(directory, 'auth.json'), 'private')
    expect(await body(await desktop.request(`agents/${agent.id}?directory=remove`, { method: 'DELETE' }))).toEqual({
      deleted: true,
      directory: 'removed',
    })
    await expect(lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(codexHome, 'sessions', 'rollout.jsonl'), 'utf8')).toBe('default history')
    expect(await readFile(join(codexHome, 'config.toml'), 'utf8')).toBe('model = "fixture"\n')
    expect((await lstat(join(codexHome, 'sessions'))).isDirectory()).toBe(true)
  })
})
