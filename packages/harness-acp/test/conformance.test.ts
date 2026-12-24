// Parts of ACP v1 a client opts into or an agent announces: plans named by ID, messages between sessions, and an agent's
// own report of its login. With the fake agent only.
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DriverTaskDetail } from '@latch-code/protocol'
import type { Bridge, HarnessDriver, HarnessPlugin } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { createAcpAgentPlugin, type AcpAgentOptions, type AgentRecord } from '../src/index.ts'

const FAST: AcpAgentOptions = { cancelGraceMs: 300, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, log: () => {} }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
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
