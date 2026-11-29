import { randomUUID } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { AppError } from '@latch-code/sdk'
import type { AgentRecord, AgentSettings } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { createAcpAgentPlugin, forgetCommandLookups } from '@latch-code/harness-acp'
import { buildHomeHelper } from '../scripts/build-home.ts'
import { latchCodeRoot } from '../src/paths.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const ADMIN = ['view', 'run', 'approve:standard', 'admin'] as const
const GOOSE = { name: 'Goose · Work', presetId: 'goose', command: 'goose', args: ['acp'], env: {} }

async function folder(prefix: string): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  cleanups.push(() => rm(path, { recursive: true, force: true }))
  return path
}

async function body<T = Record<string, unknown>>(response: Response): Promise<T> {
  const text = await response.text()
  return (text ? JSON.parse(text) : undefined) as T
}

async function audit(t: TestHost): Promise<Array<{ action: string; detail: Record<string, unknown> }>> {
  return (await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
}

describe.skipIf(process.platform !== 'darwin')('an account directory Latch makes itself', () => {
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

  async function host() {
    const root = await folder('latch-account-homes-')
    const bin = join(root, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, 'goose'), `#!/bin/sh\nexec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"\n`)
    await chmod(join(bin, 'goose'), 0o755)
    const base = join(root, 'base')
    await mkdir(base)
    const t = await startTestHost({
      dataDir: join(root, 'data'),
      workspaceRoot: join(root, 'workspace'),
      agentPlugin: (agent: AgentRecord) => createAcpAgentPlugin(agent, { stopGraceMs: 100, cancelGraceMs: 500 }),
      commandDirectories: () => [bin],
      accountHomeBase: base,
      homeHelper: binary,
    })
    cleanups.push(() => t.close())
    forgetCommandLookups()
    const desktop = await t.enroll({ listener: 'unix' })
    const browser = await t.enroll({ scopes: [...ADMIN] })
    return { t, desktop, browser, homes: join(base, 'harness-accounts', 'helpers') }
  }
  type Desktop = Awaited<ReturnType<typeof host>>['desktop']
  const add = (desktop: Desktop, managedAccount: string) =>
    desktop.confirmedJson<{ agent: AgentSettings }>('agents', { body: { ...GOOSE, managedAccount } })

  it('is made only after the confirmation that names it, and its path stays on the Host', async () => {
    const { t, desktop, browser, homes } = await host()
    const managedAccount = randomUUID()
    expect(await body(await browser.request('agents', { body: { ...GOOSE, managedAccount } }))).toMatchObject({ error: 'local-only' })
    expect(await body(await desktop.request('agents', { body: { ...GOOSE, managedAccount } }))).toMatchObject({ error: 'stepup-required' })
    const shown = t.presence.requests.at(-1)?.preview.lines.find(line => line.label === '账号配置目录')?.value
    expect(shown?.startsWith(`${homes}/agt_`)).toBe(true)
    await expect(lstat(homes)).rejects.toMatchObject({ code: 'ENOENT' })

    const { agent } = await add(desktop, managedAccount)
    expect(agent).toMatchObject({ account: true, presetId: 'goose', accountDirectoryRemovable: true })
    const info = await lstat(shown!)
    expect(info.isDirectory() && (info.mode & 0o777) === 0o700).toBe(true)
    expect(await readdir(shown!)).toEqual([])
    const listed = (await browser.json<{ agents: AgentSettings[] }>('agents?recheck=0')).agents.find(item => item.id === agent.id)
    expect(listed).toMatchObject({ account: true })
    expect(listed).not.toHaveProperty('accountDirectoryRemovable')
    expect(JSON.stringify([agent, listed, await browser.json('snapshot'), await audit(t)])).not.toContain(shown)

    // The same request names the same account; a second one is another directory.
    const again = await desktop.request('agents', { body: { ...GOOSE, managedAccount } })
    expect(again.status).toBe(409)
    expect(await body(again)).toMatchObject({ error: 'agent-account-bound', agentId: agent.id })
    const other = await add(desktop, randomUUID())
    expect(other.agent.id).not.toBe(agent.id)
    expect((await readdir(homes)).length).toBe(2)
  })

  it('is refused where Latch cannot run the login, or together with a chosen directory', async () => {
    const { desktop, homes } = await host()
    const chosen = await folder('latch-account-chosen-')
    expect(
      await body(await desktop.request('agents', { body: { ...GOOSE, managedAccount: randomUUID(), accountDirectory: chosen } })),
    ).toMatchObject({ error: 'agent-account-directory' })
    // Antigravity binds only the ADC folder the person set up. (Claude gets a folder: the person signs in there with the CLI.)
    const antigravity = { name: 'Antigravity · Work', presetId: 'antigravity', command: 'agy', args: [], env: {} }
    expect(await body(await desktop.request('agents', { body: { ...antigravity, managedAccount: randomUUID() } }))).toMatchObject({
      error: 'agent-account-unsupported',
    })
    await expect(lstat(homes)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('is removed with its account only when asked from this computer, and never comes back', async () => {
    const { t, desktop, browser, homes } = await host()
    const managedAccount = randomUUID()
    const { agent } = await add(desktop, managedAccount)
    const [name] = await readdir(homes)
    const directory = join(homes, name!)
    await mkdir(join(directory, 'sessions'))
    await writeFile(join(directory, 'sessions', 'one.json'), '{}')

    expect(await body(await browser.request(`agents/${agent.id}?directory=remove`, { method: 'DELETE' }))).toMatchObject({
      error: 'local-only',
    })
    expect(await body(await desktop.request(`agents/${agent.id}?directory=remove`, { method: 'DELETE' }))).toEqual({
      deleted: true,
      directory: 'removed',
    })
    await expect(lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await audit(t)).findLast(row => row.action === 'agent.deleted')?.detail).toEqual({ agentId: agent.id, directoryRemoval: true })
    expect(await body(await desktop.request('agents', { body: { ...GOOSE, managedAccount } }))).toMatchObject({
      error: 'agent-account-bound',
    })
    await expect(lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('stays when its removal cannot be put on record, though the account goes', async () => {
    const { t, desktop, homes } = await host()
    const { agent } = await add(desktop, randomUUID())
    const append = t.host.security.audit.append.bind(t.host.security.audit)
    const spy = vi
      .spyOn(t.host.security.audit, 'append')
      .mockImplementation(event =>
        event.action === 'agent.deleted' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
      )
    cleanups.push(async () => spy.mockRestore())
    const response = await desktop.request(`agents/${agent.id}?directory=remove`, { method: 'DELETE' })
    expect(response.headers.get('x-latch-audit')).toBe('failed')
    expect(await body(response)).toEqual({ deleted: true, directory: 'kept' })
    expect((await readdir(homes)).length).toBe(1)
  })

  it('stays when the account is only removed, and a chosen directory is never deleted', async () => {
    const { t, desktop, homes } = await host()
    const { agent } = await add(desktop, randomUUID())
    expect(await body(await desktop.request(`agents/${agent.id}`, { method: 'DELETE' }))).toEqual({ deleted: true })
    expect((await readdir(homes)).length).toBe(1)
    expect((await audit(t)).findLast(row => row.action === 'agent.deleted')?.detail).toEqual({ agentId: agent.id })

    const chosen = await folder('latch-account-chosen-')
    const bound = await desktop.confirmedJson<{ agent: AgentSettings }>('agents', {
      body: { ...GOOSE, name: 'Goose · Own', accountDirectory: chosen },
    })
    expect(bound.agent).not.toHaveProperty('accountDirectoryRemovable')
    const refused = await desktop.request(`agents/${bound.agent.id}?directory=remove`, { method: 'DELETE' })
    expect(refused.status).toBe(409)
    expect(await body(refused)).toMatchObject({ error: 'agent-account-directory-kept' })
    expect((await desktop.json<{ agents: AgentSettings[] }>('agents?recheck=0')).agents.some(item => item.id === bound.agent.id)).toBe(true)
    expect((await lstat(chosen)).isDirectory()).toBe(true)
  })
})
