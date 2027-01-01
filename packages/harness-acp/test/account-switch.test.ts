// Moving a session to another account of its preset (`SetConfigOptions.account`), against the fake Codex app-server and
// the fake Claude SDK: no network, no model, no person's own home.
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DriverTaskDetail } from '@latch-code/protocol'
import type { Bridge, HarnessDriver, HarnessHostOptions, HarnessPlugin, HarnessTurnRecord } from '@latch-code/sdk'
import { FAKE_CODEX_APP_SERVER } from '@latch-code/testkit'
import {
  createAcpAgentPlugin,
  forgetCommandLookups,
  resolveCommand,
  setCommandSearch,
  setLoginPrograms,
  type AccountBindingRecord,
  type AcpAgentOptions,
  type AgentRecord,
} from '../src/index.ts'
import { accountEnvironment, programPaths } from '../src/environment.ts'
import { launchHash } from '../src/permission.ts'
import { HARNESS_PROFILES } from '../src/profiles/index.ts'
import { setClaudeQuery, type ClaudeQuery } from '../src/wires/claude.ts'
import { claudeFixture, line, prompt, uuidOf, type ClaudeFixture } from './helpers/claude-store.ts'
import { FULL, fullDisk } from './helpers/full-disk.ts'
import { storedState, writeStoredState } from './helpers/stored.ts'

const FAST: AcpAgentOptions = { cancelGraceMs: 2_000, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, log: () => {} }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  setClaudeQuery(undefined)
  setCommandSearch(undefined)
  setLoginPrograms(undefined)
  forgetCommandLookups()
})

let requests = 0
const rid = () => `account-${++requests}`

async function activate(plugin: HarnessPlugin): Promise<HarnessDriver> {
  const drivers: HarnessDriver[] = []
  const disposers: Array<() => void | Promise<void>> = []
  await plugin.activate({
    registerHarness: driver => void drivers.push(driver),
    registerProvider: () => {},
    registerTool: () => {},
    registerClientPanel: () => {},
    registerSkill: () => {},
    registerTransport: () => {},
    registerUiPanel: () => {},
    registerModelService: () => {},
    registerHarnessOffer: () => {},
    registerMethod: () => {},
    findCommand: () => undefined,
    settings: { get: () => undefined, secret: () => undefined },
    onDispose: dispose => void disposers.push(dispose),
  })
  cleanups.push(async () => {
    for (const dispose of disposers.reverse()) await dispose()
  })
  return drivers[0]!
}

interface LogEntry {
  pid: number
  event: string
  method?: string | null
  params?: Record<string, unknown>
  codexHome?: string | null
  sqliteHome?: string | null
}

async function until(bridge: Bridge, id: string, predicate: (detail: DriverTaskDetail) => boolean): Promise<DriverTaskDetail> {
  await vi.waitFor(async () => expect(predicate(await bridge.detail(id))).toBe(true), { timeout: 8_000, interval: 10 })
  return bridge.detail(id)
}
const settled = (bridge: Bridge, id: string) =>
  until(bridge, id, detail => detail.summary.status !== 'running' && detail.summary.status !== 'waiting-approval')
const systemText = (detail: DriverTaskDetail) =>
  detail.messages
    .filter(message => message.role === 'system')
    .map(message => message.text)
    .join('\n')

/**
 * A computer whose `codex` is the fake app-server, with the owner `codex` bound to home A and `codex-b` to home B.
 * `shared`: B links its sessions to A's home. A home named `broken` makes `codex` exit at once.
 */
async function codexComputer(
  shared: boolean,
  host: Pick<HarnessHostOptions, 'turnEnded'> = {},
  extraAccounts: Partial<Pick<NonNullable<AcpAgentOptions['accounts']>, 'catalogue'>> = {},
  extraEnv: Record<string, string> = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-account-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  const main = join(root, 'main')
  const dataDir = join(root, 'data')
  const tmpRoot = join(root, 'run-tmp')
  const homeA = join(root, 'home-a')
  const homeB = join(root, 'home-b')
  const broken = join(root, 'broken')
  for (const directory of [bin, main, homeA, homeB, broken]) await mkdir(directory)
  await mkdir(tmpRoot, { mode: 0o700 })
  const logFile = join(root, 'codex.log')
  const limits = join(root, 'limits.json')
  const exports = Object.entries({
    FAKE_ACP_LOG: logFile,
    FAKE_CODEX_STATE: join(root, 'threads.json'),
    FAKE_CODEX_RATE_LIMITS_UPDATE: limits,
    ...extraEnv,
  })
    .map(([name, value]) => `export ${name}='${value}'`)
    .join('\n')
  // The account's home comes from the runtime, never from this wrapper.
  await writeFile(
    join(bin, 'codex'),
    `#!/bin/sh\n${exports}\nif [ "$CODEX_HOME" = '${broken}' ]; then exit 3; fi\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
  )
  await chmod(join(bin, 'codex'), 0o755)
  setCommandSearch(() => [bin])
  setLoginPrograms(resolveCommand)
  forgetCommandLookups()
  const record: AgentRecord = {
    id: 'codex',
    name: 'Codex A',
    presetId: 'codex',
    accountDirectory: homeA,
    command: 'codex',
    args: [],
    env: {},
    enabled: true,
  }
  const bindings = new Map<string, AccountBindingRecord>([
    ['codex', { id: 'codex', name: 'Codex A', presetId: 'codex', accountDirectory: homeA }],
    [
      'codex-b',
      {
        id: 'codex-b',
        name: 'Codex B',
        presetId: 'codex',
        accountDirectory: homeB,
        ...(shared ? { sharedSessions: { home: homeA } } : {}),
      },
    ],
    ['codex-broken', { id: 'codex-broken', name: 'Codex X', presetId: 'codex', accountDirectory: broken }],
  ])
  const ended: string[] = []
  const driver = await activate(
    createAcpAgentPlugin(record, {
      ...FAST,
      storeAccess: { configDigest: () => 'a'.repeat(64) },
      accounts: { binding: id => bindings.get(id), turnEnded: id => void ended.push(id), ...extraAccounts },
    }),
  )
  const open = async (): Promise<Bridge> => {
    const bridge = driver.create({
      ...host,
      dataDir,
      workspaceRoot: main,
      tmpRoot,
      workspaces: () => [main],
      projects: () => [{ id: 'proj', folders: [{ id: 'app', path: main }] }],
      providerId: 'unused',
      registry: {
        acquire() {
          throw new Error('unused')
        },
      },
    })
    cleanups.push(() => bridge.close())
    await bridge.start()
    return bridge
  }
  const log = async (): Promise<LogEntry[]> =>
    (await readFile(logFile, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as LogEntry)
  /** The home of the process each logged entry came from. */
  const homes = async () => {
    const entries = await log()
    const byPid = new Map(entries.filter(entry => entry.event === 'start').map(entry => [entry.pid, entry]))
    return { entries, homeOf: (entry: LogEntry) => byPid.get(entry.pid) }
  }
  const record$ = async () => ((await storedState(dataDir)) as { tasks: Record<string, { acp: Record<string, unknown> }> }).tasks
  const start = async (bridge: Bridge, prompt: string) => {
    const { launchHash } = await bridge.launchPreview!({ cwd: main })
    const { sessionId } = await bridge.createTask({ prompt, requestId: rid(), cwd: main, expectedLaunchHash: launchHash })
    expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
    return sessionId
  }
  const model = async (bridge: Bridge, id: string) =>
    (await bridge.detail(id)).config!.find(option => option.category === 'model')!.currentValue
  return { root, homeA, homeB, bindings, ended, open, log, homes, acp: record$, start, model, limits }
}

const snapshot = (used: number) =>
  JSON.stringify({
    limitId: 'codex',
    limitName: null,
    normalModelSlug: null,
    primary: { usedPercent: used, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 7200 },
    secondary: null,
    credits: null,
    individualLimit: null,
    spendControlReached: null,
    planType: null,
    rateLimitReachedType: null,
  })

describe('a session moving to another account of its preset', () => {
  it('sets a shared Codex binding’s thread database to the shared home', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-account-env-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const own = join(root, 'b')
    const home = join(root, 'a')
    const sqlite = join(root, 'sqlite')
    for (const directory of [own, home, sqlite]) await mkdir(directory)
    expect(accountEnvironment({ presetId: 'codex', accountDirectory: own })).toEqual({ CODEX_HOME: own, CODEX_SQLITE_HOME: own })
    expect(accountEnvironment({ presetId: 'codex', accountDirectory: own, sharedSessions: { home } })).toEqual({
      CODEX_HOME: own,
      CODEX_SQLITE_HOME: home,
    })
    expect(accountEnvironment({ presetId: 'codex', accountDirectory: own, sharedSessions: { home, sqliteHome: sqlite } })).toEqual({
      CODEX_HOME: own,
      CODEX_SQLITE_HOME: sqlite,
    })
    expect(accountEnvironment({ presetId: 'claude-agent', accountDirectory: own, sharedSessions: { home } })).toEqual({
      CLAUDE_CONFIG_DIR: own,
    })
    expect(() => accountEnvironment({ presetId: 'codex', accountDirectory: own, sharedSessions: { home: join(root, 'gone') } })).toThrow(
      expect.objectContaining({ code: 'harness-account-unavailable' }),
    )
    expect(() => accountEnvironment({ presetId: 'pi', accountDirectory: own, sharedSessions: { home } })).toThrow(
      expect.objectContaining({ code: 'harness-account-unavailable' }),
    )
  })

  it('in one store resumes the same thread as the other account, and keeps that account across a restart', async () => {
    const t = await codexComputer(true)
    let bridge = await t.open()
    const id = await t.start(bridge, 'echo one')
    const thread = (await t.acp())[id]!.acp.acpSessionId
    const before = (await t.acp())[id]!.acp.launchHash
    await bridge.setConfig!(id, 'model', await t.model(bridge, id), { account: { id: 'codex-b', sameStore: true } })
    let detail = await bridge.detail(id)
    expect(detail.summary.account).toBe('codex-b')
    expect(systemText(detail)).toContain('账号改为 Codex B')
    expect(systemText(detail)).not.toContain('带文字记录')
    const record = (await t.acp())[id]!.acp
    expect(record.acpSessionId).toBe(thread)
    expect(record.account).toBe('codex-b')
    expect(record.launchHash).not.toBe(before)
    expect(record.accountMove).toBeUndefined()
    await bridge.prompt(id, 'echo two', rid())
    expect((await settled(bridge, id)).summary.status).toBe('idle')
    await bridge.close()

    bridge = await t.open()
    detail = await bridge.detail(id)
    expect(detail.summary.account).toBe('codex-b')
    await bridge.prompt(id, 'echo three', rid())
    expect((await settled(bridge, id)).summary.status).toBe('idle')
    const { entries, homeOf } = await t.homes()
    const resumes = entries.filter(entry => entry.event === 'recv' && entry.method === 'thread/resume')
    expect(resumes.length).toBeGreaterThanOrEqual(2)
    for (const resume of resumes) {
      expect(resume.params?.threadId).toBe(thread)
      expect(homeOf(resume)).toMatchObject({ codexHome: t.homeB, sqliteHome: t.homeA })
    }
    expect(entries.filter(entry => entry.event === 'recv' && entry.method === 'thread/start')).toHaveLength(1)
    expect((await t.acp())[id]!.acp.acpSessionId).toBe(thread)
  })

  it('labels each compaction with the account that ran it on a shared thread', async () => {
    const t = await codexComputer(true)
    const bridge = await t.open()
    const id = await t.start(bridge, 'auto-compact-complete')
    await bridge.setConfig!(id, 'model', await t.model(bridge, id), { account: { id: 'codex-b', sameStore: true } })
    await bridge.prompt(id, 'auto-compact-complete', rid())
    const detail = await settled(bridge, id)
    expect(detail.summary.account).toBe('codex-b')
    const { entries, homeOf } = await t.homes()
    const turns = entries.filter(entry => entry.event === 'recv' && entry.method === 'turn/start')
    expect(turns.map(turn => homeOf(turn)?.codexHome)).toEqual([t.homeA, t.homeB])

    // A rename does not restart the process or change the names already recorded.
    t.bindings.set('codex-b', { ...t.bindings.get('codex-b')!, name: 'Codex · 工作' })
    await bridge.prompt(id, 'auto-compact-complete', rid())
    const renamed = await settled(bridge, id)
    const compactions = renamed.messages.filter(message => message.id.startsWith('compaction:'))
    expect(compactions.map(message => message.text)).toEqual(['Codex A 已压缩上下文', 'Codex B 已压缩上下文', 'Codex · 工作 已压缩上下文'])
  })

  it('in another store opens a new thread there whose first message carries the record, and deletes each thread in its own home', async () => {
    const t = await codexComputer(false)
    let bridge = await t.open()
    const id = await t.start(bridge, 'echo one')
    const first = (await t.acp())[id]!.acp.acpSessionId as string
    const seed = '以下是记录\n<会话记录>…</会话记录>\n\n'
    await bridge.setConfig!(id, 'model', await t.model(bridge, id), { account: { id: 'codex-b', sameStore: false, seed } })
    expect(systemText(await bridge.detail(id))).toContain('账号改为 Codex B · 带文字记录')
    let record = (await t.acp())[id]!.acp
    const second = record.acpSessionId as string
    expect(second).toBeDefined()
    expect(second).not.toBe(first)
    expect(record.earlierSessionIds).toEqual([first])
    expect(record.sessionAccounts).toBeUndefined()
    expect(record.seed).toBe(seed)
    await bridge.prompt(id, 'echo two', rid())
    const detail = await settled(bridge, id)
    const user = detail.messages.filter(message => message.role === 'user').at(-1)!
    expect(user.text.startsWith(seed)).toBe(true)
    expect(user.accountSeed).toEqual({ from: 'Codex A', prefixLength: seed.length })
    expect(user.freshContext).toBeUndefined()
    record = (await t.acp())[id]!.acp
    expect(record.seed).toBeUndefined()
    const { entries, homeOf } = await t.homes()
    const turn = entries.filter(entry => entry.event === 'recv' && entry.method === 'turn/start').at(-1)!
    expect(JSON.stringify(turn.params?.input)).toContain('以下是记录')
    expect(homeOf(turn)?.codexHome).toBe(t.homeB)

    // Back to the owner, again in another store: B's thread is kept as B's. The owner already has a cached catalogue,
    // so switching back defers creating the new thread until the next prompt instead of opening an empty one.
    await bridge.setConfig!(id, 'model', await t.model(bridge, id), { account: { id: 'codex', sameStore: false } })
    record = (await t.acp())[id]!.acp
    expect(record.account).toBeUndefined()
    expect((await bridge.detail(id)).summary.account).toBeUndefined()
    expect(record.sessionAccounts).toEqual({ [second]: 'codex-b' })
    expect(record.acpSessionId).toBeUndefined()
    await bridge.prompt(id, 'echo three', rid())
    expect((await settled(bridge, id)).summary.status).toBe('idle')
    record = (await t.acp())[id]!.acp
    const third = record.acpSessionId as string
    expect(third).toBeDefined()
    expect(third).not.toBe(first)
    expect(third).not.toBe(second)

    // Which account keeps each thread is on record across a restart.
    await bridge.close()
    bridge = await t.open()
    await bridge.remove!(id)
    await vi.waitFor(
      async () => {
        const after = await t.homes()
        const deletes = after.entries.filter(entry => entry.event === 'recv' && entry.method === 'thread/delete')
        expect(Object.fromEntries(deletes.map(entry => [entry.params?.threadId, after.homeOf(entry)?.codexHome]))).toEqual({
          [first]: t.homeA,
          [second]: t.homeB,
          [third]: t.homeA,
        })
      },
      { timeout: 8_000, interval: 50 },
    )
  })

  it('goes back to the account it left when the Host stopped during a move', async () => {
    const t = await codexComputer(true)
    let bridge = await t.open()
    const id = await t.start(bridge, 'echo one')
    const before = structuredClone((await t.acp())[id]!.acp)
    await bridge.setConfig!(id, 'model', await t.model(bridge, id), { account: { id: 'codex-b', sameStore: true } })
    await bridge.close()
    // The record as it is between the move's first write and its end.
    const data = join(t.root, 'data')
    const state = (await storedState(data)) as { tasks: Record<string, { acp: Record<string, unknown> }> }
    state.tasks[id]!.acp.accountMove = { acpSessionId: before.acpSessionId, launchHash: before.launchHash }
    await writeStoredState(data, state)
    bridge = await t.open()
    expect((await bridge.detail(id)).summary.account).toBeUndefined()
    await bridge.prompt(id, 'echo two', rid())
    expect((await settled(bridge, id)).summary.status).toBe('idle')
    const record = (await t.acp())[id]!.acp
    expect(record).toMatchObject({ acpSessionId: before.acpSessionId, launchHash: before.launchHash })
    expect(record.account).toBeUndefined()
    expect(record.accountMove).toBeUndefined()
    const { entries, homeOf } = await t.homes()
    expect(homeOf(entries.filter(entry => entry.event === 'recv' && entry.method === 'turn/start').at(-1)!)?.codexHome).toBe(t.homeA)
  })

  it('starts over on the same account with the record when asked to', async () => {
    const t = await codexComputer(true)
    const bridge = await t.open()
    const id = await t.start(bridge, 'echo one')
    const first = (await t.acp())[id]!.acp.acpSessionId
    await bridge.setConfig!(id, 'model', await t.model(bridge, id), {
      account: { id: 'codex', sameStore: true, reseed: true, seed: 'RECORD\n' },
    })
    const record = (await t.acp())[id]!.acp
    expect(record.acpSessionId).not.toBe(first)
    expect(record.earlierSessionIds).toEqual([first])
    expect(record.account).toBeUndefined()
    expect(record.seed).toBe('RECORD\n')
    expect(systemText(await bridge.detail(id))).toContain('账号改为 Codex A · 带文字记录')
  })

  it('puts back account, thread, launch and seed when the other account cannot start', async () => {
    const t = await codexComputer(true)
    const bridge = await t.open()
    const id = await t.start(bridge, 'echo one')
    const before = structuredClone((await t.acp())[id]!.acp)
    await expect(
      bridge.setConfig!(id, 'model', await t.model(bridge, id), { account: { id: 'codex-broken', sameStore: false, seed: 'RECORD\n' } }),
    ).rejects.toMatchObject({ details: { configOutcome: 'refused' } })
    const after = (await t.acp())[id]!.acp
    expect(after.account).toBeUndefined()
    expect(after.acpSessionId).toBe(before.acpSessionId)
    expect(after.launchHash).toBe(before.launchHash)
    expect(after.seed).toBeUndefined()
    expect(after.accountMove).toBeUndefined()
    expect((await bridge.detail(id)).summary.account).toBeUndefined()
    await bridge.prompt(id, 'echo two', rid())
    expect((await settled(bridge, id)).summary.status).toBe('idle')
    const { entries, homeOf } = await t.homes()
    expect(homeOf(entries.filter(entry => entry.event === 'recv' && entry.method === 'turn/start').at(-1)!)?.codexHome).toBe(t.homeA)
  })

  it('goes back to the account, route and rows it had when the move cannot be recorded, and moves once it can', async () => {
    const disk = fullDisk()
    const t = await codexComputer(true)
    const bridge = await t.open()
    const id = await t.start(bridge, 'echo one')
    const before = await bridge.detail(id)
    const move = async () => bridge.setConfig!(id, 'model', await t.model(bridge, id), { account: { id: 'codex-b', sameStore: true } })
    disk.full = () => true
    await expect(move()).rejects.toMatchObject(FULL)
    const after = await bridge.detail(id)
    expect(after.summary.account).toBeUndefined()
    expect(after.messages).toEqual(before.messages)
    disk.clear()
    await move()
    expect((await bridge.detail(id)).summary.account).toBe('codex-b')
    expect((await t.acp())[id]!.acp.account).toBe('codex-b')
  })

  it('keeps another account’s pushed limits off the owner and asks that account to read its own', async () => {
    const turns: HarnessTurnRecord[] = []
    const t = await codexComputer(true, { turnEnded: turn => void turns.push(turn) })
    await writeFile(t.limits, snapshot(31))
    const bridge = await t.open()
    const id = await t.start(bridge, 'echo one')
    await vi.waitFor(() => expect(bridge.quota?.()?.windows[0]?.usedPercent).toBe(31))
    await bridge.setConfig!(id, 'model', await t.model(bridge, id), { account: { id: 'codex-b', sameStore: true } })
    await writeFile(t.limits, snapshot(77))
    await bridge.prompt(id, 'echo two', rid())
    expect((await settled(bridge, id)).summary.status).toBe('idle')
    await vi.waitFor(() => expect(t.ended).toEqual(['codex-b']))
    expect(bridge.quota?.()?.windows[0]?.usedPercent).toBe(31)
    await vi.waitFor(() => expect(turns.at(-1)?.account).toBe('codex-b'))
    expect(turns[0]?.account).toBeUndefined()
  })

  it('marks a turn the service failed for another login’s reasoning, and only that failure', async () => {
    const t = await codexComputer(true)
    const bridge = await t.open()
    const id = await t.start(bridge, 'echo one')
    await bridge.setConfig!(id, 'model', await t.model(bridge, id), { account: { id: 'codex-b', sameStore: true } })
    await bridge.prompt(id, 'fail', rid())
    await settled(bridge, id)
    await bridge.prompt(id, 'rejected', rid())
    const detail = await settled(bridge, id)
    const failures = detail.messages.filter(message => message.role === 'system' && message.state === 'failed')
    expect(failures.map(message => message.errorCode)).toEqual([undefined, 'native-session-rejected'])
    expect(systemText(detail)).toContain('Codex B 警告：stream disconnected, retrying')
    expect(failures[0]!.text).toContain('Codex B 返回错误：The model service failed')
    expect(failures[1]!.text).toContain('invalid_encrypted_content')
  })

  it('refuses to run as an account that is gone, and can still go back to the owner', async () => {
    const t = await codexComputer(true)
    const bridge = await t.open()
    const id = await t.start(bridge, 'echo one')
    const thread = (await t.acp())[id]!.acp.acpSessionId
    await bridge.setConfig!(id, 'model', await t.model(bridge, id), { account: { id: 'codex-b', sameStore: true } })
    await bridge.close()
    t.bindings.delete('codex-b')
    const reopened = await t.open()
    expect((await reopened.detail(id)).summary.account).toBe('codex-b')
    await expect(reopened.prompt(id, 'echo two', rid())).rejects.toMatchObject({ code: 'harness-account-unavailable' })
    await expect(
      reopened.setConfig!(id, 'model', await t.model(reopened, id), { account: { id: 'codex-b', sameStore: true } }),
    ).rejects.toMatchObject({ code: 'harness-account-unavailable' })
    await reopened.setConfig!(id, 'model', await t.model(reopened, id), { account: { id: 'codex', sameStore: true } })
    expect((await reopened.detail(id)).summary.account).toBeUndefined()
    expect((await t.acp())[id]!.acp.acpSessionId).toBe(thread)
    await reopened.prompt(id, 'echo three', rid())
    expect((await settled(reopened, id)).summary.status).toBe('idle')
  })

  it('recovers a pre-bindingHash legacy session off a removed peer account across profileVersion upgrades', async () => {
    const t = await codexComputer(true)
    const bridge = await t.open()
    const id = await t.start(bridge, 'echo legacy-one')
    const thread = (await t.acp())[id]!.acp.acpSessionId
    await bridge.setConfig!(id, 'model', await t.model(bridge, id), { account: { id: 'codex-b', sameStore: true } })
    await bridge.close()

    // Rewrite persisted state to a pre-bindingHash record created under an earlier profileVersion.
    const dataDir = join(t.root, 'data')
    const state = (await storedState(dataDir)) as { tasks: Record<string, { acp: Record<string, unknown> }> }
    const codexProfile = HARNESS_PROFILES.get('codex')!
    const resolved = resolveCommand('codex')!
    const legacyDef = {
      resolvedCommand: resolved,
      args: [] as string[],
      definitionEnv: {},
      accountDirectory: t.homeA,
      presetId: 'codex',
      profileVersion: Math.max(1, codexProfile.version - 1),
      ...(codexProfile.permission.inheritEnv ? { inheritEnv: codexProfile.permission.inheritEnv } : {}),
      programs: programPaths(codexProfile.permission),
    }
    const legacyOwnerHash = launchHash(legacyDef)
    const legacyPeerHash = launchHash({
      ...legacyDef,
      account: { id: 'codex-b', accountDirectory: t.homeB, sharedSessions: { home: t.homeA } },
    })
    const acp = state.tasks[id]!.acp
    delete acp.bindingHash
    acp.definitionHash = legacyOwnerHash
    acp.accountBase = legacyOwnerHash
    acp.launchHash = legacyPeerHash
    await writeStoredState(dataDir, state)

    t.bindings.delete('codex-b')
    const reopened = await t.open()
    await expect(reopened.prompt(id, 'echo blocked', rid())).rejects.toMatchObject({ code: 'harness-account-unavailable' })
    await reopened.setConfig!(id, 'model', await t.model(reopened, id), { account: { id: 'codex', sameStore: true } })
    const migratedAcp = (await t.acp())[id]!.acp
    expect(migratedAcp.acpSessionId).toBe(thread)
    expect(migratedAcp.bindingHash).toMatch(/^[0-9a-f]{64}$/)
    expect(migratedAcp.definitionHash).not.toBe(legacyOwnerHash)
    await reopened.prompt(id, 'echo legacy-recovered', rid())
    expect((await settled(reopened, id)).summary.status).toBe('idle')
  })

  it('defers process startup when target catalogue is cached and applies model, thinking and speed on the next turn', async () => {
    const catalogueB = {
      options: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: 'gpt-fake',
          options: [
            { value: 'gpt-fake', name: 'GPT Fake' },
            { value: 'gpt-fake-mini', name: 'GPT Fake Mini' },
          ],
        },
        {
          id: 'reasoning_effort',
          name: 'Reasoning',
          category: 'thought_level',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
        {
          id: 'service_tier',
          name: '速度',
          category: 'model_config',
          currentValue: 'default',
          options: [
            { value: 'default', name: '标准' },
            { value: 'priority', name: '快速' },
          ],
        },
      ],
      perModel: [
        {
          model: 'gpt-fake',
          options: [
            {
              id: 'reasoning_effort',
              name: 'Reasoning',
              category: 'thought_level',
              currentValue: 'medium',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
            {
              id: 'service_tier',
              name: '速度',
              category: 'model_config',
              currentValue: 'default',
              options: [
                { value: 'default', name: '标准' },
                { value: 'priority', name: '快速' },
              ],
            },
          ],
        },
        {
          model: 'gpt-fake-mini',
          options: [
            {
              id: 'reasoning_effort',
              name: 'Reasoning',
              category: 'thought_level',
              currentValue: 'low',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
              ],
            },
          ],
        },
      ],
      reportedAt: '2026-12-07T00:00:00.000Z',
      source: 'check' as const,
    }
    const t = await codexComputer(
      true,
      {},
      { catalogue: id => (id === 'codex-b' ? { catalogue: catalogueB } : undefined) },
      { FAKE_CODEX_TIERS: '1' },
    )
    const bridge = await t.open()
    const id = await t.start(bridge, 'echo one')
    const startsBefore = (await t.log()).filter(entry => entry.event === 'start').length

    // Switching to B with a cached catalogue updates models, thinking and speed immediately without spawning B yet.
    await bridge.setConfig!(id, 'model', 'gpt-fake-mini', { account: { id: 'codex-b', sameStore: true } })
    let detail = await bridge.detail(id)
    expect(detail.summary.account).toBe('codex-b')
    expect(detail.config?.find(option => option.category === 'model')?.currentValue).toBe('gpt-fake-mini')
    expect(detail.config?.find(option => option.category === 'thought_level')?.options.map(item => item.value)).toEqual(['low', 'medium'])
    expect(detail.config?.find(option => option.id === 'service_tier')).toBeUndefined()

    // Follow-up model, thinking and speed changes while detached also stay instant with zero process spawn, and
    // re-selecting an already shown detached value (such as chained model + level picks) keeps its pending start choice.
    await bridge.setConfig!(id, 'model', 'gpt-fake')
    await bridge.setConfig!(id, 'reasoning_effort', 'high')
    await bridge.setConfig!(id, 'service_tier', 'priority')
    await bridge.setConfig!(id, 'model', 'gpt-fake')
    await bridge.setConfig!(id, 'reasoning_effort', 'high')
    detail = await bridge.detail(id)
    expect(detail.config?.find(option => option.category === 'model')?.currentValue).toBe('gpt-fake')
    expect(detail.config?.find(option => option.category === 'thought_level')?.currentValue).toBe('high')
    expect(detail.config?.find(option => option.id === 'service_tier')?.currentValue).toBe('priority')
    expect((await t.log()).filter(entry => entry.event === 'start')).toHaveLength(startsBefore)

    // The next prompt spawns B once, resumes the shared thread, and sends the chosen model, effort and speed.
    await bridge.prompt(id, 'echo two', rid())
    expect((await settled(bridge, id)).summary.status).toBe('idle')
    const { entries, homeOf } = await t.homes()
    const startsAfter = entries.filter(entry => entry.event === 'start')
    expect(startsAfter).toHaveLength(startsBefore + 1)
    const turn = entries.filter(entry => entry.event === 'recv' && entry.method === 'turn/start').at(-1)!
    expect(homeOf(turn)).toMatchObject({ codexHome: t.homeB, sqliteHome: t.homeA })
    expect(turn.params).toMatchObject({ model: 'gpt-fake', effort: 'high', serviceTier: 'priority' })
  })
})

/** The fake SDK: says which plan it is logged in to by the configuration directory it was started with. */
class AccountQuery implements ClaudeQuery {
  private queue: unknown[] = []
  private waiting?: (result: IteratorResult<unknown>) => void
  private done = false
  constructor(
    readonly options: Record<string, unknown>,
    prompt: AsyncIterable<unknown>,
    private readonly maxPlanDir: string,
  ) {
    void (async () => {
      for await (const item of prompt) {
        const uuid = (item as { uuid?: string }).uuid
        // The API refusing thinking blocks another login signed, in the words Claude Code reports it.
        if (JSON.stringify(item).includes('rejected')) {
          this.send({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            user_message_uuid: uuid,
            errors: ['API Error: 400 messages.1.content.0: Invalid `signature` in `thinking` block'],
          })
          continue
        }
        this.send({ type: 'assistant', parent_tool_use_id: null, message: { id: `m-${rid()}`, content: [{ type: 'text', text: 'ok' }] } })
        this.send({
          type: 'result',
          subtype: 'success',
          is_error: false,
          user_message_uuid: uuid,
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      }
    })()
  }
  private send(message: unknown): void {
    if (this.waiting) {
      const next = this.waiting
      this.waiting = undefined
      next({ value: message, done: false })
    } else this.queue.push(message)
  }
  configDir(): string | undefined {
    return (this.options.env as Record<string, string | undefined> | undefined)?.CLAUDE_CONFIG_DIR
  }
  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: () =>
        this.queue.length
          ? Promise.resolve({ value: this.queue.shift(), done: false })
          : this.done
            ? Promise.resolve({ value: undefined, done: true })
            : new Promise(resolve => (this.waiting = resolve)),
    }
  }
  async interrupt() {
    return {}
  }
  async setPermissionMode() {}
  async setModel() {}
  async applyFlagSettings() {}
  async initializationResult() {
    const plan = this.configDir() === this.maxPlanDir ? 'max' : 'pro'
    return {
      models: [{ value: 'default', displayName: 'Default', resolvedModel: 'claude-x' }],
      commands: [],
      account: { subscriptionType: plan },
    }
  }
  async supportedCommands() {
    return []
  }
  async getContextUsage() {
    return { totalTokens: 10, maxTokens: 1000, model: 'claude-x' }
  }
  async stopTask() {}
  close() {
    this.done = true
    this.waiting?.({ value: undefined, done: true })
  }
}

describe('a Claude session moving to another account', () => {
  it('runs as the other account’s configuration directory, keeps its login off the owner, and deletes each transcript there', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-claude-account-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const a = await claudeFixture()
    const b = await claudeFixture()
    cleanups.push(() => a.remove())
    cleanups.push(() => b.remove())
    const bin = join(root, 'bin')
    const main = join(root, 'main')
    for (const directory of [bin, main, join(root, 'data'), join(root, 'run-tmp')]) await mkdir(directory, { recursive: true, mode: 0o700 })
    await writeFile(join(bin, 'claude'), `#!/bin/sh\nif [ "$1" = --version ]; then echo '2.1.327 (Claude Code)'; fi\n`)
    await chmod(join(bin, 'claude'), 0o755)
    setCommandSearch(() => [bin])
    setLoginPrograms(resolveCommand)
    forgetCommandLookups()
    const queries: AccountQuery[] = []
    setClaudeQuery(({ prompt, options }) => {
      const made = new AccountQuery(options, prompt, b.config)
      queries.push(made)
      return made
    })
    const record: AgentRecord = {
      id: 'claude',
      name: 'Claude A',
      presetId: 'claude-agent',
      command: 'claude',
      args: [],
      env: {},
      accountDirectory: a.config,
      enabled: true,
    }
    const bindings = new Map<string, AccountBindingRecord>([
      ['claude-b', { id: 'claude-b', name: 'Claude B', presetId: 'claude-agent', accountDirectory: b.config }],
    ])
    const driver = await activate(
      createAcpAgentPlugin(record, { ...FAST, claudeStore: true, accounts: { binding: id => bindings.get(id) } }),
    )
    expect(driver.capabilities?.models?.accountSwitch).toBe(true)
    const open = async () => {
      const bridge = driver.create({
        projects: () => [{ id: 'proj', folders: [{ id: 'main', path: main }] }],
        dataDir: join(root, 'data'),
        workspaceRoot: main,
        tmpRoot: join(root, 'run-tmp'),
        workspaces: () => [main],
        providerId: 'unused',
        registry: {
          acquire() {
            throw new Error('unused')
          },
        },
      } as HarnessHostOptions)
      cleanups.push(() => bridge.close())
      await bridge.start()
      return bridge
    }
    let bridge = await open()
    const { launchHash } = await bridge.launchPreview!({ cwd: main })
    const { sessionId } = await bridge.createTask({ prompt: 'hi', requestId: rid(), cwd: main, expectedLaunchHash: launchHash })
    expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
    expect(queries.at(-1)?.configDir()).toBe(a.config)
    const first = queries.at(-1)!.options.sessionId as string
    await vi.waitFor(() => expect(driver.login?.()?.reported?.label).toBe('Claude Pro'))
    const value = (await bridge.detail(sessionId)).config!.find(option => option.category === 'model')!.currentValue
    await bridge.setConfig!(sessionId, 'model', value, { account: { id: 'claude-b', sameStore: false, seed: 'RECORD\n' } })
    expect((await bridge.detail(sessionId)).summary.account).toBe('claude-b')
    await bridge.prompt(sessionId, 'again', rid())
    expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
    expect(queries.at(-1)?.configDir()).toBe(b.config)
    const second = queries.at(-1)!.options.sessionId as string
    expect(second).not.toBe(first)
    // B's login was pushed by B's process; the owner shows none rather than B's.
    expect(driver.login?.()?.reported?.label).not.toBe('Claude Max')
    // A turn the API refused for the other login's thinking signatures fails with the code a client offers a reseed for.
    await bridge.prompt(sessionId, 'rejected', rid())
    const refused = (await settled(bridge, sessionId)).messages.filter(item => item.role === 'system' && item.state === 'failed')
    expect(refused.map(item => item.errorCode)).toEqual(['native-session-rejected'])
    expect(refused[0]!.text).toContain('Claude B 返回错误')

    // Each transcript where its account keeps it, and a copy of the same ID in the other store, which stays.
    const write = (fixture: ClaudeFixture, id: string) => fixture.write(id, [line(id, main, 'sdk-ts')(prompt(uuidOf(7), null, 'one'))])
    const inA = await write(a, first)
    const firstInB = await write(b, first)
    const inB = await write(b, second)
    const secondInA = await write(a, second)
    await bridge.close()
    bridge = await open()
    await bridge.remove!(sessionId)
    await vi.waitFor(() => expect([existsSync(inA), existsSync(inB)]).toEqual([false, false]), { timeout: 8_000, interval: 20 })
    expect([existsSync(firstInB), existsSync(secondInA)]).toEqual([true, true])
  })
})

describe('the history store of an account that shares the default account’s sessions', () => {
  const bridgeOf = async (record: Parameters<typeof createAcpAgentPlugin>[0], root: string) =>
    (await activate(createAcpAgentPlugin(record, FAST))).create({
      dataDir: join(root, `${record.id}-data`),
      workspaceRoot: root,
      tmpRoot: join(root, `${record.id}-tmp`),
      workspaces: () => [root],
      projects: () => [],
      providerId: 'unused',
      registry: { acquire: () => ({}) as never },
    } as unknown as HarnessHostOptions)

  it('is the default account’s, so neither lists the other’s sessions nor brings one in twice; a separate one is its own', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-account-store-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const [codexHome, claudeHome, shared, separate] = ['codex-home', 'claude-home', 'shared', 'separate'].map(name => join(root, name))
    for (const directory of [codexHome, claudeHome, shared, separate]) await mkdir(directory)
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome)
    const codex = { presetId: 'codex', command: '/opt/x/codex', args: [], env: {}, enabled: true }
    const claude = { presetId: 'claude-agent', command: '/opt/x/claude-agent-acp', args: [], env: {}, enabled: true }
    const store = async (record: Parameters<typeof createAcpAgentPlugin>[0]) => (await bridgeOf(record, root)).historyStore!()
    const codexDefault = await store({ ...codex, id: 'codex', name: 'Codex' })
    expect(await store({ ...codex, id: 'codex-b', name: 'Codex B', accountDirectory: shared, sharedSessions: { home: codexHome } })).toBe(
      codexDefault,
    )
    expect(await store({ ...codex, id: 'codex-c', name: 'Codex C', accountDirectory: separate })).not.toBe(codexDefault)
    const claudeDefault = await store({ ...claude, id: 'claude', name: 'Claude' })
    expect(
      await store({ ...claude, id: 'claude-b', name: 'Claude B', accountDirectory: shared, sharedSessions: { home: claudeHome } }),
    ).toBe(claudeDefault)
    expect(await store({ ...claude, id: 'claude-c', name: 'Claude C', accountDirectory: separate })).not.toBe(claudeDefault)
  })
})
