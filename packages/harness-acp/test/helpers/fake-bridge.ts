import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, vi } from 'vitest'
import type { DriverTaskDetail } from '@latch-code/protocol'
import type { Bridge, HarnessDriver, HarnessHostOptions, HarnessPlugin } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { createAcpAgentPlugin, type AcpAgentOptions, type LogEvent } from '../../src/index.ts'

const FAST: AcpAgentOptions = { cancelGraceMs: 300, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000 }

/** One line of the fake agent's own log (`FAKE_ACP_LOG`). */
export interface FakeLogEntry {
  pid: number
  event: string
  method?: string | null
  [key: string]: unknown
}

let requests = 0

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
  onTestFinished(async () => {
    for (const dispose of disposers.reverse()) await dispose()
  })
  return drivers[0]!
}

/**
 * The fake ACP agent behind the real driver, in fresh directories that go when the test ends. `env` are the agent's
 * `FAKE_ACP_*` switches; `definition` makes it a preset's agent, read through that preset's profile; every bridge `open`
 * returns is closed with the test, after which the same data can be opened again as a restarted Host would.
 */
export async function fakeAgent(env: Record<string, string> = {}, options: AcpAgentOptions = {}, definition: { presetId?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'latch-acp-fake-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const tmpRoot = join(root, 'run-tmp')
  const logFile = join(root, 'agent.log')
  await mkdir(workspace)
  await mkdir(tmpRoot, { mode: 0o700 })
  /** What the driver wrote to the owner-only Host log. */
  const diagnostics: string[] = []
  /** The events those lines carried, in order. */
  const events: LogEvent[] = []
  const driver = await activate(
    createAcpAgentPlugin(
      {
        id: 'fake',
        name: 'Fake',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        enabled: true,
        env: { FAKE_ACP_STATE: join(root, 'agent-state.json'), FAKE_ACP_LOG: logFile, ...env },
        ...definition,
      },
      {
        ...FAST,
        log: (text, event) => {
          diagnostics.push(text)
          if (event) events.push(event)
        },
        ...options,
      },
    ),
  )
  return {
    root,
    workspace,
    dataDir,
    diagnostics,
    events,
    driver,
    /** `host`: what a test sets of the Host's side, such as its clock. */
    async open(host: Partial<HarnessHostOptions> = {}): Promise<Bridge> {
      const bridge = driver.create({
        dataDir,
        workspaceRoot: workspace,
        tmpRoot,
        providerId: 'unused',
        registry: {
          acquire() {
            throw new Error('ACP sessions do not lease Host providers')
          },
        },
        securityEvent: () => {},
        ...host,
      })
      onTestFinished(() => bridge.close())
      await bridge.start()
      return bridge
    },
    /** A new session whose first turn is `prompt`. */
    async start(bridge: Bridge, prompt: string): Promise<string> {
      const { launchHash } = await bridge.launchPreview!({ cwd: workspace })
      const { sessionId } = await bridge.createTask({
        prompt,
        requestId: `fake-${++requests}`,
        cwd: workspace,
        expectedLaunchHash: launchHash,
      })
      return sessionId
    },
    /** Another turn of the session. */
    prompt: (bridge: Bridge, sessionId: string, prompt: string) => bridge.prompt(sessionId, prompt, `fake-${++requests}`),
    async log(): Promise<FakeLogEntry[]> {
      const text = await readFile(logFile, 'utf8').catch(() => '')
      return text
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as FakeLogEntry)
    },
  }
}

export async function until(
  bridge: Bridge,
  id: string,
  predicate: (detail: DriverTaskDetail) => boolean,
  timeout = 8_000,
): Promise<DriverTaskDetail> {
  await vi.waitFor(async () => expect(predicate(await bridge.detail(id))).toBe(true), { timeout, interval: 10 })
  return bridge.detail(id)
}

/** The session once its turn is over, however it ended. */
export const settled = (bridge: Bridge, id: string, timeout?: number) =>
  until(bridge, id, detail => detail.summary.status !== 'running' && detail.summary.status !== 'waiting-approval', timeout)

export const systemText = (detail: DriverTaskDetail) =>
  detail.messages
    .filter(message => message.role === 'system')
    .map(message => message.text)
    .join('\n')

export const assistantText = (detail: DriverTaskDetail) =>
  detail.messages
    .filter(message => message.role === 'assistant')
    .map(message => message.text)
    .join('')

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
