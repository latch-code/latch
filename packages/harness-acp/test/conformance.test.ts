// Parts of ACP v1 a client opts into or an agent announces: plans named by ID, messages between sessions, and an agent's
// own report of its login. With the fake agent only.
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DriverTaskDetail } from '@latch-code/protocol'
import type { Bridge, HarnessDriver, HarnessPlugin } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { statusLogin } from '../src/auth.ts'
import { createAcpAgentPlugin, resolveCommand, setLoginPrograms, type AcpAgentOptions, type AgentRecord } from '../src/index.ts'
import { checkLogin, harnessLogin } from '../src/login.ts'
import { agentProbePreview, probeAgent } from '../src/probe.ts'

const FAST: AcpAgentOptions = { cancelGraceMs: 300, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, log: () => {} }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  setLoginPrograms(undefined)
})

let requests = 0
const rid = () => `conformance-${++requests}`

interface LogEntry {
  event: string
  method?: string | null
  params?: Record<string, unknown>
  [key: string]: unknown
}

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
    registerModelService: () => {},
    registerHarnessOffer: () => {},
    registerMethod: () => {},
    findCommand: () => undefined,
    settings: { get: () => undefined, secret: () => undefined },
    registerUiPanel: () => {},
    onDispose: dispose => void disposers.push(dispose),
  })
  cleanups.push(async () => {
    for (const dispose of disposers.reverse()) await dispose()
  })
  return drivers[0]!
}

/** A bridge on the fake agent in fresh directories; `overrides` change its definition (a preset's profile, say). */
async function setup(env: Record<string, string> = {}, overrides: Partial<AgentRecord> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'latch-conformance-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const tmpRoot = join(root, 'run-tmp')
  await mkdir(workspace)
  await mkdir(tmpRoot, { mode: 0o700 })
  const logFile = join(root, 'agent.log')
  const record: AgentRecord = {
    // An id per fixture: login facts are kept per definition for the life of the process.
    id: `fake-${++requests}`,
    name: 'Fake',
    command: process.execPath,
    args: [FAKE_ACP_AGENT],
    enabled: true,
    env: { FAKE_ACP_STATE: join(root, 'agent-state.json'), FAKE_ACP_LOG: logFile, ...env },
    ...overrides,
  }
  const driver = await activate(createAcpAgentPlugin(record, FAST))
  const bridge: Bridge = driver.create({
    dataDir: join(root, 'data'),
    workspaceRoot: workspace,
    tmpRoot,
    providerId: 'unused',
    registry: {
      acquire() {
        throw new Error('ACP sessions do not lease Host providers')
      },
    },
    securityEvent: () => {},
  })
  cleanups.push(() => bridge.close())
  await bridge.start()
  const settled = async (sessionId: string): Promise<DriverTaskDetail> => {
    await vi.waitFor(async () => expect(['running', 'waiting-approval']).not.toContain((await bridge.detail(sessionId)).summary.status), {
      timeout: 8_000,
      interval: 10,
    })
    return bridge.detail(sessionId)
  }
  return {
    root,
    dataDir: join(root, 'data'),
    record,
    driver,
    bridge,
    workspace,
    settled,
    /** Starts a session with `prompt` and waits for its turn to end. */
    async turn(prompt: string): Promise<DriverTaskDetail> {
      const { launchHash } = await bridge.launchPreview!({ cwd: workspace })
      const { sessionId } = await bridge.createTask({ prompt, requestId: rid(), expectedLaunchHash: launchHash })
      return settled(sessionId)
    },
    async log(): Promise<LogEntry[]> {
      const text = await readFile(logFile, 'utf8').catch(() => '')
      return text
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as LogEntry)
    },
  }
}

const received = (log: LogEntry[], method: string) => log.filter(entry => entry.event === 'recv' && entry.method === method)
const capabilities = (log: LogEntry[]) => received(log, 'initialize')[0]!.params!.clientCapabilities as Record<string, unknown>
/** A preset whose profile takes plan approval itself, on the fake agent. */
const CURSOR = { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'agent,plan,ask', FAKE_ACP_INITIAL_MODE: 'agent' }

describe('plans named by ID', () => {
  it('are asked for, so an agent that keeps to ACP names its plans and Latch reads them into the checklist', async () => {
    const fixture = await setup()
    const one = await fixture.turn('plan')
    expect(capabilities(await fixture.log()).plan).toEqual({})
    expect((await fixture.log()).filter(entry => entry.event === 'checklist').map(entry => entry.sessionUpdate)).toEqual(['plan_update'])
    expect(one.plan).toEqual([
      { content: 'Read', status: 'completed', priority: 'high' },
      { content: 'Write', status: 'in_progress', priority: 'medium' },
    ])
    // Two plans by ID, one of them Markdown, whose task lines carry no priority.
    const both = await fixture.turn('plans')
    expect(both.plan).toEqual([
      { content: 'Read', status: 'completed', priority: 'high' },
      { content: 'Compare', status: 'in_progress', priority: 'low' },
      { content: 'Build', status: 'completed' },
      { content: 'Release', status: 'pending' },
    ])
  })

  it('are not asked for where the profile takes plan approval itself, and the agent’s whole checklist is read as before', async () => {
    const fixture = await setup(CURSOR, { presetId: 'cursor' })
    const one = await fixture.turn('plan')
    expect(one.summary.status, JSON.stringify(one.messages.at(-1))).toBe('idle')
    const log = await fixture.log()
    expect(capabilities(log)).not.toHaveProperty('plan')
    // What it was told before this capability existed, key for key.
    expect(Object.keys(capabilities(log)).sort()).toEqual(['auth', 'fs', 'session', 'subagents', 'terminal'])
    expect(log.filter(entry => entry.event === 'checklist').map(entry => entry.sessionUpdate)).toEqual(['plan'])
    expect(one.plan).toEqual([
      { content: 'Read', status: 'completed', priority: 'high' },
      { content: 'Write', status: 'in_progress', priority: 'medium' },
    ])
    // The same steps as one whole checklist, then a second without the first plan's.
    expect((await fixture.turn('plans drop')).plan).toEqual([
      { content: 'Build', status: 'completed', priority: 'medium' },
      { content: 'Release', status: 'pending', priority: 'medium' },
    ])
  })
})

describe("an agent's own report of its login, as ACP defines it", () => {
  const EMAIL = 'person@example.com'
  const asked = (log: LogEntry[]) => received(log, 'auth/status')

  it('reads the state and the label of the account in use, and nothing else of an account', () => {
    const account = { label: 'Fake Pro', active: true, name: 'Person', email: EMAIL, organization: 'Example Org', description: EMAIL }
    const read = statusLogin({ state: 'authenticated', accounts: [{ label: 'Vertex AI' }, account] })
    expect(read).toEqual({ status: 'authenticated', label: 'Fake Pro' })
    // One account is the one in use; of several with none marked, Latch does not pick.
    expect(statusLogin({ state: 'authenticated', accounts: [{ label: 'OpenAI API key' }] })).toEqual({
      status: 'authenticated',
      label: 'OpenAI API key',
    })
    expect(statusLogin({ state: 'authenticated', accounts: [{ label: 'A' }, { label: 'B' }] })).toEqual({ status: 'authenticated' })
    // An entry Latch cannot read is left out; a label that names an account or holds a key is not shown.
    expect(statusLogin({ state: 'authenticated', accounts: [{ active: true }, 7, { label: 'Team', active: true }] })?.label).toBe('Team')
    expect(statusLogin({ state: 'authenticated', accounts: [{ label: `Plan · ${EMAIL}`, active: true }] })).toEqual({
      status: 'authenticated',
    })
    expect(statusLogin({ state: 'authenticated', accounts: [{ label: `key sk-${'a'.repeat(40)}`, active: true }] })?.label).not.toContain(
      'a'.repeat(40),
    )
    expect(statusLogin({ state: 'unauthenticated', accounts: [{ label: 'Stale', active: true }] })).toEqual({ status: 'unauthenticated' })
    // A session can start without a login: shown as logged in, and saying why.
    expect(statusLogin({ state: 'not_required' })).toEqual({ status: 'authenticated', label: '无需登录' })
    for (const state of ['unknown', '_vendor_expiring', 'something_new']) expect(statusLogin({ state })).toEqual({ status: 'unknown' })
    expect(statusLogin({ accounts: [] })).toBeUndefined()
  })

  it('asks a process that announces the query once, holds its answer while it runs, and follows what it sends after', async () => {
    const fixture = await setup({ FAKE_ACP_STATUS_QUERY: '1' })
    const first = await fixture.turn('echo hi')
    await vi.waitFor(() => expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'authenticated', label: 'Fake Pro' }))
    expect(asked(await fixture.log()).map(entry => entry.params)).toEqual([{}])
    expect(JSON.stringify(harnessLogin(fixture.record))).not.toContain(EMAIL)
    // The same process says its login is gone, then something Latch cannot read, which says nothing.
    await fixture.bridge.prompt(first.summary.id, 'auth-update unauthenticated', rid())
    await fixture.settled(first.summary.id)
    await vi.waitFor(() => expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'unauthenticated' }))
    await fixture.bridge.prompt(first.summary.id, 'auth-update _vendor_state', rid())
    await fixture.settled(first.summary.id)
    await vi.waitFor(() => expect(harnessLogin(fixture.record)?.reported).toBeUndefined())
    await fixture.bridge.prompt(first.summary.id, 'auth-update not_required', rid())
    await fixture.settled(first.summary.id)
    await vi.waitFor(() => expect(harnessLogin(fixture.record)?.reported).toEqual({ status: 'authenticated', label: '无需登录' }))
    const log = await fixture.log()
    // Still one query for the one process, and never a login on the person's behalf.
    expect(asked(log)).toHaveLength(1)
    expect(received(log, 'authenticate')).toEqual([])
    await fixture.bridge.close()
    expect(harnessLogin(fixture.record)?.reported).toBeUndefined()
    // Nothing kept on disk holds the account.
    for (const name of await readdir(fixture.dataDir, { recursive: true })) {
      const path = join(fixture.dataDir, String(name))
      if ((await stat(path)).isFile()) expect(await readFile(path, 'utf8')).not.toContain(EMAIL)
    }
  })

  it('never asks an agent that did not announce the query', async () => {
    const fixture = await setup()
    await fixture.turn('echo hi')
    expect(asked(await fixture.log())).toEqual([])
  })

  it('gives a definition with no profile a login state in a launch test and in a check of its own, without a session', async () => {
    const loginFile = join(tmpdir(), `latch-conformance-login-${process.pid}-${++requests}`)
    cleanups.push(() => rm(loginFile, { force: true }))
    const fixture = await setup({ FAKE_ACP_STATUS_QUERY: '1', FAKE_ACP_LOGIN_FILE: loginFile })
    const probe = async () => {
      const preview = await agentProbePreview(fixture.record, { dataDir: fixture.dataDir, cwd: fixture.root })
      return probeAgent(fixture.record, { dataDir: fixture.dataDir, cwd: fixture.root, expectedLaunchHash: preview.launchHash })
    }
    expect(await probe()).toMatchObject({ status: 'ready', login: 'unauthenticated' })
    await writeFile(loginFile, 'yes')
    const ready = await probe()
    expect(ready).toMatchObject({ status: 'ready', login: 'authenticated' })
    expect(JSON.stringify(ready)).not.toContain(EMAIL)

    // The handshake taught Latch that this program answers the query; it is run for a check only once the start script
    // lets login checks reach the person's programs.
    expect(harnessLogin(fixture.record)?.checkable).toBeUndefined()
    expect(await checkLogin(fixture.record)).toEqual({ status: 'unknown' })
    setLoginPrograms(resolveCommand)
    expect(harnessLogin(fixture.record)?.checkable).toBe(true)
    expect(await checkLogin(fixture.record)).toEqual({ status: 'authenticated' })
    await rm(loginFile)
    expect(await checkLogin(fixture.record)).toEqual({ status: 'unauthenticated' })
    const log = await fixture.log()
    expect(received(log, 'session/new')).toEqual([])
    expect(received(log, 'authenticate')).toEqual([])
    expect(asked(log)).toHaveLength(4)
  })
})
