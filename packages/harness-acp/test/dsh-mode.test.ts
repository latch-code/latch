import { chmod, mkdtemp, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DriverTaskDetail } from '@latch-code/protocol'
import type { Bridge, HarnessDriver, HarnessPlugin } from '@latch-code/sdk'
import { createAcpAgentPlugin, forgetCommandLookups, setCommandSearch, setLoginPrograms } from '../src/index.ts'
import { DSH_CONSULTATION_GUARD_VERSION, guardedDshSession, prepareDshMode, readDshMode } from '../src/profiles/dsh-mode.ts'
import { AcpWire } from '../src/wires/acp.ts'

const roots: string[] = []
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  setCommandSearch(undefined)
  setLoginPrograms(undefined)
  forgetCommandLookups()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'latch-dsh-mode-'))
  roots.push(root)
  return root
}

describe('the dsh permission service bridge', () => {
  it('accepts only guard evidence bound to this launch, turn and guard version', () => {
    const key = 'a'.repeat(64)
    const actual = { sessionId: 'session-a', version: DSH_CONSULTATION_GUARD_VERSION, executionId: key }
    expect(guardedDshSession(actual, key)).toBe('session-a')
    expect(guardedDshSession(actual, 'b'.repeat(64))).toBeUndefined()
    expect(guardedDshSession({ ...actual, version: 0 }, key)).toBeUndefined()
    expect(guardedDshSession({ sessionId: 'session-a' }, key)).toBeUndefined()
  })

  it('changes through the public service and reports its actual value, while a check never calls its setter', async () => {
    const root = await directory()
    await prepareDshMode(root, 'workspace-write')
    const plugin = (await import(pathToFileURL(join(root, 'latch-permission.mjs')).href)) as {
      apply(context: unknown, config: { mode?: string }): void
    }
    const session = { header: { id: 'session-a' } }
    for (const selected of ['workspace-write', undefined]) {
      let current = 'read-only'
      const handlers = new Map<string, (...args: unknown[]) => void>()
      const set = vi.fn((_session, value: string) => {
        current = value
      })
      const records: unknown[] = []
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
        records.push(JSON.parse(String(chunk)))
        return true
      })
      try {
        plugin.apply(
          {
            permissionPresets: { set, current: () => current },
            on: (name: string, handler: (...args: unknown[]) => void) => handlers.set(name, handler),
          },
          selected === undefined ? {} : { mode: selected },
        )
        handlers.get('agent/created')!({ agent: { session } })
        expect(set).toHaveBeenCalledTimes(selected === undefined ? 0 : 1)
        expect(records).toEqual([{ jsonrpc: '2.0', method: '_latch/permission', params: { sessionId: 'session-a', mode: current } }])
      } finally {
        write.mockRestore()
      }
    }
    expect((await stat(join(root, 'latch-permission.mjs'))).mode & 0o777).toBe(0o600)
    expect((await stat(join(root, 'latch-permission.patch.json'))).mode & 0o777).toBe(0o600)
  })

  it('rejects unknown modes before writing a launch patch and ignores malformed reports', async () => {
    await expect(prepareDshMode(await directory(), 'invented')).rejects.toThrow('Unknown')
    expect(readDshMode('_latch/permission', { sessionId: 'session-a', mode: 'read-only' })).toEqual({
      sessionId: 'session-a',
      mode: 'read-only',
    })
    expect(readDshMode('_latch/permission', { sessionId: '', mode: 'read-only' })).toBeUndefined()
    expect(readDshMode('session/update', { sessionId: 'session-a', mode: 'read-only' })).toBeUndefined()
  })

  it('detects subagent _latch/permission widening and restores task.config when a DSH process-mode switch fails', async () => {
    const root = await realpath(await directory())
    const binDir = join(root, 'bin')
    const workspace = join(root, 'workspace')
    const dataDir = join(root, 'data')
    const tmpRoot = join(root, 'tmp')
    await mkdir(binDir, { recursive: true })
    await mkdir(workspace, { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await mkdir(tmpRoot, { recursive: true, mode: 0o700 })
    const fakeDsh = join(binDir, 'dsh')
    await writeFile(
      fakeDsh,
      `#!/usr/bin/env node
const readline = require('node:readline')
if (process.argv.includes('--version')) {
  process.stdout.write('0.2.2-rc.5\\n')
  process.exit(0)
}
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n')
let activePrompt = null
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'dsh', version: '0.0.1' },
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      },
    })
  } else if (msg.method === 'session/new') {
    const sid = 'dsh-root'
    send({ jsonrpc: '2.0', method: '_latch/permission', params: { sessionId: sid, mode: 'read-only' } })
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'small',
            options: [
              { value: 'small', name: 'Small' },
              { value: 'mutated', name: 'Mutated' },
            ],
          },
        ],
      },
    })
  } else if (msg.method === 'session/resume') {
    const sid = msg.params.sessionId
    // Simulate a failed process-mode switch: report mutated configOptions while staying in read-only.
    send({ jsonrpc: '2.0', method: '_latch/permission', params: { sessionId: sid, mode: 'read-only' } })
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'mutated',
            options: [
              { value: 'small', name: 'Small' },
              { value: 'mutated', name: 'Mutated' },
            ],
          },
        ],
      },
    })
  } else if (msg.method === 'session/prompt') {
    const text = (msg.params.prompt || []).map(b => b.text || '').join(' ')
    const sid = msg.params.sessionId
    if (text.includes('widen-child')) {
      activePrompt = msg.id
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'subagent_update', sessionId: 'dsh-child-1', title: 'Child', state: { state: 'running' } },
        },
      })
      send({ jsonrpc: '2.0', method: '_latch/permission', params: { sessionId: 'dsh-child-1', mode: 'danger-full-access' } })
    } else {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } },
      })
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    }
  } else if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  } else if (msg.method === 'session/cancel') {
    if (activePrompt !== null) {
      const id = activePrompt
      activePrompt = null
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
    }
  }
})
`,
    )
    await chmod(fakeDsh, 0o755)
    setCommandSearch(() => [binDir])
    setLoginPrograms(name => (name === 'dsh' ? fakeDsh : undefined))
    forgetCommandLookups()
    let driver!: HarnessDriver
    const disposers: Array<() => void | Promise<void>> = []
    const plugin: HarnessPlugin = createAcpAgentPlugin(
      { id: 'dsh', name: 'DeepSeek Harness', presetId: 'dsh', command: 'dsh', args: ['--profile', 'acp'], env: {}, enabled: true },
      { cancelGraceMs: 500, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, log: () => {} },
    )
    await plugin.activate({
      registerHarness: registered => {
        driver = registered
      },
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
    const bridge: Bridge = driver.create({
      dataDir,
      workspaceRoot: workspace,
      tmpRoot,
      providerId: 'unused',
      registry: {
        acquire() {
          throw new Error('unused')
        },
      },
    })
    cleanups.push(() => bridge.close())
    await bridge.start()
    const waitDetail = async (sessionId: string, predicate: (detail: DriverTaskDetail) => boolean): Promise<DriverTaskDetail> => {
      let latest!: DriverTaskDetail
      await vi.waitFor(
        async () => {
          latest = await bridge.detail(sessionId)
          expect(predicate(latest)).toBe(true)
        },
        { timeout: 5_000 },
      )
      return latest
    }

    const { launchHash } = await bridge.launchPreview!({ cwd: workspace })
    const { sessionId } = await bridge.createTask({ prompt: 'hello', requestId: 'dsh-1', cwd: workspace, expectedLaunchHash: launchHash })
    const idle = await waitDetail(sessionId, d => d.summary.status === 'idle')
    expect(idle.config?.find(opt => opt.id === 'model')?.currentValue).toBe('small')
    const modeOption = idle.config?.find(opt => opt.category === 'mode')
    expect(modeOption?.currentValue).toBe('read-only')

    // 1. Failed process-mode switch must restore task.config (including non-mode options) to beforeConfig.
    await expect(bridge.setConfig!(sessionId, modeOption!.id, 'workspace-write')).rejects.toMatchObject({
      status: 503,
      code: 'config-outcome-unknown',
    })
    const afterFailedSwitch = await bridge.detail(sessionId)
    expect(afterFailedSwitch.config?.find(opt => opt.id === 'model')?.currentValue).toBe('small')
    expect(afterFailedSwitch.config?.find(opt => opt.category === 'mode')?.currentValue).toBe('read-only')

    // 2. Subagent _latch/permission widening triggers permission drift and cancels the running turn.
    await bridge.prompt(sessionId, 'widen-child', 'dsh-2')
    const drifted = await waitDetail(sessionId, d => d.summary.status === 'cancelled' && Boolean(d.permission?.drift))
    expect(drifted.permission?.drift).toMatchObject({ observed: 'danger-full-access' })
    await expect(bridge.prompt(sessionId, 'after drift', 'dsh-3')).rejects.toMatchObject({ status: 409, code: 'permission-drift' })
  })
})

// Explicitly enabled for the owner's local installation: isolated home and no prompt or model request.
it.runIf(process.env.LATCH_DSH_BINARY)(
  'reads the real dsh service across a new session, restart with another mode, and a read-only check',
  async () => {
    const root = await directory()
    const home = join(root, 'home')
    const workspace = join(root, 'workspace')
    await mkdir(home)
    await mkdir(workspace)
    let sessionId: string | undefined
    for (const [mode, expected] of [
      ['read-only', 'read-only'],
      ['workspace-write', 'workspace-write'],
      [undefined, 'workspace-write'],
    ] as const) {
      const launch = await prepareDshMode(join(root, `launch-${mode ?? 'check'}`), mode)
      const readings: Array<{ sessionId: string; mode: string }> = []
      const wire = AcpWire.spawn(
        {
          command: process.env.LATCH_DSH_BINARY!,
          args: ['--profile', 'acp', ...launch.args],
          cwd: workspace,
          env: { HOME: home, DSH_HOME: join(home, '.dsh'), PATH: process.env.PATH ?? '', TMPDIR: root, ...launch.env },
          maxLineBytes: 64 * 1024 * 1024,
          redact: text => text,
        },
        {
          request: async () => ({ outcome: { outcome: 'cancelled' } }),
          notification: (method, params) => {
            const reading = readDshMode(method, params)
            if (reading) readings.push(reading)
          },
          exit: () => {},
        },
      )
      try {
        await wire.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, 30_000)
        const result = await wire.request(
          sessionId ? 'session/resume' : 'session/new',
          { ...(sessionId ? { sessionId } : {}), cwd: workspace, mcpServers: [] },
          30_000,
        )
        if (!sessionId) sessionId = (result as { sessionId: string }).sessionId
        expect(sessionId).toBeTruthy()
        await vi.waitFor(() => expect(readings).toContainEqual({ sessionId, mode: expected }), { timeout: 3_000 })
      } finally {
        await wire.stop('stop', 2_000)
      }
    }
  },
  120_000,
)
