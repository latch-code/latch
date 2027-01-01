import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, vi } from 'vitest'
import type { DriverTaskDetail } from '@latch-code/protocol'
import type { Bridge, HarnessHostOptions, PromptOptions } from '@latch-code/sdk'
import { FAKE_PI_AGENT } from '@latch-code/testkit'
import { createAcpAgentPlugin } from '../../src/index.ts'
import { activate } from './replay.ts'

interface PiLog {
  pid: number
  event: string
  type?: string
  message?: string
  [key: string]: unknown
}

/** The fake pi behind the real driver, with an extension of the person's, in directories that go with the test. */
export async function fakePi(env: Record<string, string> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-fake-')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const sessions = join(root, 'sessions')
  const logFile = join(root, 'pi.log')
  for (const path of [workspace, sessions]) await mkdir(path)
  await mkdir(join(root, 'tmp'), { mode: 0o700 })
  const cleanups: Array<() => Promise<void> | void> = []
  onTestFinished(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup()
  })
  const driver = await activate(
    createAcpAgentPlugin(
      {
        id: 'pi',
        name: 'pi',
        presetId: 'pi',
        command: process.execPath,
        args: [FAKE_PI_AGENT],
        env: { FAKE_PI_EXTENSION: '1', FAKE_PI_SESSIONS: sessions, FAKE_PI_LOG: logFile, ...env },
        enabled: true,
      },
      { cancelGraceMs: 2_000, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, log: () => {} },
    ),
    cleanups,
  )
  let requests = 0
  const settled = async (bridge: Bridge, id: string): Promise<DriverTaskDetail> => {
    await vi.waitFor(async () => expect(['running', 'waiting-approval']).not.toContain((await bridge.detail(id)).summary.status), {
      timeout: 8_000,
      interval: 10,
    })
    return bridge.detail(id)
  }
  return {
    root,
    workspace,
    sessions,
    settled,
    async open(host: Partial<HarnessHostOptions> = {}): Promise<Bridge> {
      const bridge = driver.create({
        dataDir: join(root, 'data'),
        workspaceRoot: workspace,
        tmpRoot: join(root, 'tmp'),
        providerId: 'unused',
        registry: {
          acquire() {
            throw new Error('pi sessions do not lease Host providers')
          },
        },
        securityEvent: () => {},
        ...host,
      })
      cleanups.push(() => bridge.close())
      await bridge.start()
      return bridge
    },
    /** A session whose first turn is `prompt`, settled. */
    async start(bridge: Bridge, prompt = 'hello', options: PromptOptions = {}): Promise<string> {
      const { launchHash } = await bridge.launchPreview!({ cwd: workspace })
      const { sessionId } = await bridge.createTask({
        prompt,
        requestId: `pi-${++requests}`,
        cwd: workspace,
        expectedLaunchHash: launchHash,
        ...options,
      })
      await settled(bridge, sessionId)
      return sessionId
    },
    /** Another turn, settled. */
    async turn(bridge: Bridge, id: string, prompt: string, options?: PromptOptions): Promise<DriverTaskDetail> {
      await bridge.prompt(id, prompt, `pi-${++requests}`, options)
      return settled(bridge, id)
    },
    async log(): Promise<PiLog[]> {
      const text = await readFile(logFile, 'utf8').catch(() => '')
      return text
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as PiLog)
    },
    /** Every command pi got from Latch but its state reads. */
    async sent(type: string): Promise<PiLog[]> {
      return (await this.log()).filter(line => line.event === 'recv' && line.type === type)
    },
  }
}

export const rows = (detail: DriverTaskDetail, role: string) => detail.messages.filter(item => item.role === role).map(item => item.text)
export const option = (detail: DriverTaskDetail, category: string) => detail.config?.find(item => item.category === category)?.currentValue
