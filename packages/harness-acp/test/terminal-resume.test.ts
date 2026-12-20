import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FAKE_CODEX_APP_SERVER } from '@latch-code/testkit'
import type { Bridge, HarnessDriver, HarnessPlugin } from '@latch-code/sdk'
import {
  createAcpAgentPlugin,
  forgetCommandLookups,
  resolveCommand,
  setCommandSearch,
  setLoginPrograms,
  type AcpAgentOptions,
  type AgentRecord,
} from '../src/index.ts'
import { terminalResumeCommand, terminalResumeSupported } from '../src/terminal-resume.ts'

const FAST: AcpAgentOptions = { cancelGraceMs: 2_000, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, log: () => {} }
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
  setCommandSearch(undefined)
  setLoginPrograms(undefined)
  forgetCommandLookups()
})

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
    for (const dispose of disposers.toReversed()) await dispose()
  })
  return drivers[0]!
}

describe('terminal resume command builder', () => {
  const base = (presetId: string, accountDirectory?: string): Pick<AgentRecord, 'presetId' | 'accountDirectory'> => ({
    presetId,
    ...(accountDirectory ? { accountDirectory } : {}),
  })

  it('builds official CLI resume commands for default non-isolated presets and rejects shell metacharacters or isolated homes', () => {
    expect(terminalResumeSupported(base('claude-agent'))).toBe(true)
    expect(terminalResumeSupported(base('codex'))).toBe(true)
    expect(terminalResumeSupported(base('opencode'))).toBe(true)
    expect(terminalResumeSupported(base('codex', '/tmp/isolated-account'))).toBe(false)
    expect(terminalResumeSupported(base('goose'))).toBe(false)

    expect(terminalResumeCommand(base('claude-agent'), 'sess_123-abc')).toBe('claude --resume sess_123-abc')
    expect(terminalResumeCommand(base('codex'), '01972a4f-88b1-7f00-9abc-112233445566')).toBe(
      'codex resume 01972a4f-88b1-7f00-9abc-112233445566',
    )
    expect(terminalResumeCommand(base('opencode'), 'oc:session.42')).toBe('opencode -s oc:session.42')

    for (const unsafe of ['', 'id with space', 'id;rm -rf /', 'id\nwhoami', '../escape', '$HOME']) {
      expect(terminalResumeCommand(base('codex'), unsafe)).toBeUndefined()
    }
    expect(terminalResumeCommand(base('codex', '/tmp/isolated'), 'valid-id')).toBeUndefined()
  })
})

describe('AgentRuntime.prepareTerminalResume', () => {
  it('stops a warm idle background agent process before handing off the resume command, and refuses routed or unstarted sessions', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-term-resume-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const bin = join(root, 'bin')
    const main = join(root, 'main')
    const dataDir = join(root, 'data')
    const tmpRoot = join(root, 'run-tmp')
    const home = join(root, 'home')
    for (const dir of [bin, main, home]) await mkdir(dir)
    await mkdir(tmpRoot, { mode: 0o700 })
    const logFile = join(root, 'codex.log')
    await writeFile(
      join(bin, 'codex'),
      `#!/bin/sh\nexport HOME='${home}'\nexport CODEX_HOME='${home}'\nexport FAKE_ACP_LOG='${logFile}'\nexport FAKE_CODEX_STATE='${join(root, 'threads.json')}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
    )
    await chmod(join(bin, 'codex'), 0o755)
    setCommandSearch(() => [bin])
    setLoginPrograms(resolveCommand)
    forgetCommandLookups()

    const record: AgentRecord = {
      id: 'codex',
      name: 'Codex',
      presetId: 'codex',
      command: 'codex',
      args: [],
      env: {},
      enabled: true,
    }
    const driver = await activate(createAcpAgentPlugin(record, FAST))
    expect(driver.terminalResume).toBe(true)

    const bridge: Bridge = driver.create({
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

    const { launchHash } = await bridge.launchPreview!({ cwd: main })
    const { sessionId } = await bridge.createTask({
      requestId: 'req-1',
      prompt: 'hello',
      cwd: main,
      expectedLaunchHash: launchHash,
    })
    await vi.waitFor(
      async () => {
        const detail = await bridge.detail(sessionId)
        expect(detail.summary.status).toBe('idle')
      },
      { timeout: 8_000, interval: 15 },
    )

    const readLogs = async () =>
      (await readFile(logFile, 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .map(entry => JSON.parse(entry) as { pid: number; event: string })

    const beforeLogs = await readLogs()
    const startedPid = beforeLogs.find(entry => entry.event === 'start')?.pid
    expect(startedPid).toBeTypeOf('number')

    // Prepare terminal resume: stops the warm idle process so two drivers do not attach at once, and returns `codex resume <id>`.
    const resumed = await bridge.prepareTerminalResume!(sessionId)
    expect(resumed.command).toMatch(/^codex resume [A-Za-z0-9._:-]+$/u)

    // Verify the warm background process exited cleanly.
    await vi.waitFor(() => {
      let alive = true
      try {
        process.kill(startedPid!, 0)
      } catch {
        alive = false
      }
      expect(alive).toBe(false)
    })

    // The session is the terminal's now: warming would start a second driver beside the CLI, so it is refused.
    expect(await bridge.warm!(sessionId)).toBe(false)
    expect((await readLogs()).filter(entry => entry.event === 'start')).toHaveLength(1)

    // A turn sent here takes the session back, and from then on it warms like any other.
    await bridge.prompt(sessionId, 'back in Latch', 'req-2')
    await vi.waitFor(
      async () => {
        const detail = await bridge.detail(sessionId)
        expect(detail.summary.status).toBe('idle')
      },
      { timeout: 8_000, interval: 15 },
    )
    expect((await readLogs()).filter(entry => entry.event === 'start')).toHaveLength(2)
    await bridge.prepareTerminalResume!(sessionId)
    expect(await bridge.warm!(sessionId)).toBe(false)
  })
})
