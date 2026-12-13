import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LADDER_MODE } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { ClaudeStore, claudeStoreAvailable } from '../src/claude-store.ts'
import { claudeStartMode, startModeOf } from '../src/start-mode.ts'
import { claudeProfile } from '../src/profiles/claude-agent.ts'
import { createAcpAgentPlugin, setCommandSearch, type AgentRecord } from '../src/index.ts'
import { activate, openBridge } from './helpers/replay.ts'
import { claudeFixture, type ClaudeFixture } from './helpers/claude-store.ts'

const cleanups: Array<() => Promise<void> | void> = []
let fixture: ClaudeFixture | undefined
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await fixture?.remove()
  fixture = undefined
  setCommandSearch(undefined)
})

const permission = claudeProfile.permission
const settings = (extra: Partial<Parameters<typeof claudeStartMode>[0]> = {}) => ({
  disableBypass: false,
  disableAuto: false,
  allow: [],
  hooks: false,
  managed: false,
  ...extra,
})

describe('the mode a harness’s own CLI is configured to start in', () => {
  it('takes a mode Claude’s settings name, and refuses one this computer would not run', () => {
    expect(claudeStartMode(settings({ startMode: 'acceptEdits' }), permission)).toBe('acceptEdits')
    expect(claudeStartMode(settings({ startMode: 'plan' }), permission)).toBe('plan')
    // Nothing read, nothing on the ladder, and a mode of another harness: the start keeps the strictest mode that asks.
    expect(claudeStartMode(settings(), permission)).toBeUndefined()
    expect(claudeStartMode(undefined, permission)).toBeUndefined()
    expect(claudeStartMode(settings({ startMode: 'yolo' }), permission)).toBeUndefined()
    expect(claudeStartMode(settings({ startMode: 'acceptEdits' }), undefined)).toBeUndefined()
    // A mode the settings themselves disable, or that root could not switch to either.
    expect(claudeStartMode(settings({ startMode: 'bypassPermissions' }), permission)).toBe('bypassPermissions')
    expect(claudeStartMode(settings({ startMode: 'bypassPermissions', disableBypass: true }), permission)).toBeUndefined()
    expect(claudeStartMode(settings({ startMode: 'bypassPermissions' }), permission, true)).toBeUndefined()
    expect(claudeStartMode(settings({ startMode: 'auto' }), permission)).toBe('auto')
    expect(claudeStartMode(settings({ startMode: 'auto', disableAuto: true }), permission)).toBeUndefined()
  })

  it('says which configured modes are wider than the strictest mode that asks', () => {
    expect(startModeOf('acceptEdits', permission)).toEqual({ mode: 'acceptEdits', wider: true })
    expect(startModeOf('plan', permission)).toEqual({ mode: 'plan', wider: false })
    expect(startModeOf('default', permission)).toEqual({ mode: 'default', wider: false })
    // A mode off the ladder counts as wider, as everywhere else.
    expect(startModeOf('invented', permission)).toEqual({ mode: 'invented', wider: true })
    expect(startModeOf(undefined, permission)).toBeUndefined()
  })

  it.runIf(claudeStoreAvailable())(
    'reads it from Claude’s own settings, and reads none when a repository’s own settings would widen it',
    async () => {
      fixture = await claudeFixture()
      await writeFile(
        join(fixture.config, 'settings.json'),
        JSON.stringify({ permissions: { defaultMode: 'acceptEdits', disableBypassPermissionsMode: 'disable' } }),
      )
      const read = await new ClaudeStore(fixture.env).settings(fixture.project)
      expect(claudeStartMode(read, permission)).toBe('acceptEdits')
      expect(startModeOf(claudeStartMode(read, permission), permission)).toEqual({ mode: 'acceptEdits', wider: true })
      await mkdir(join(fixture.project, '.claude'), { recursive: true })
      await writeFile(join(fixture.project, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'auto' } }))
      expect(claudeStartMode(await new ClaudeStore(fixture.env).settings(fixture.project), permission)).toBeUndefined()
    },
  )
})

async function fakeAgentBridge(modeWidened?: HostModeWidened) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-start-mode-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const tmpRoot = join(root, 'run-tmp')
  await mkdir(workspace)
  await mkdir(tmpRoot, { mode: 0o700 })
  const record: AgentRecord = {
    id: 'qwen',
    name: 'Qwen Code',
    presetId: 'qwen',
    command: process.execPath,
    args: [FAKE_ACP_AGENT],
    env: { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'plan,default,auto-edit,auto,yolo', FAKE_ACP_INITIAL_MODE: 'default' },
    confirmedCommand: process.execPath,
    enabled: true,
  }
  const driver = await activate(
    createAcpAgentPlugin(record, { stopGraceMs: 300, requestTimeoutMs: 5_000, restartDelayMs: 0, log: () => {} }),
    cleanups,
  )
  const bridge = await openBridge(driver, { dataDir: join(root, 'data'), workspace, tmpRoot }, cleanups, modeWidened ? { modeWidened } : {})
  return { bridge, workspace }
}

type HostModeWidened = (input: { sessionId: string; mode: string; requestId: string; source?: 'cli-default' }) => Promise<void>

describe('a start in the mode the harness’s own CLI is configured for', () => {
  it('starts in that mode and has it on record before the session exists', async () => {
    const seen: Array<{ sessionId: string; mode: string; source?: string }> = []
    const { bridge, workspace } = await fakeAgentBridge(async input => void seen.push(input))
    const { sessionId } = await bridge.createTask({ prompt: 'hi', requestId: 'configured', cwd: workspace, cliStartMode: 'auto' })
    expect(seen).toEqual([{ sessionId, mode: 'auto', requestId: 'configured', source: 'cli-default' }])
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 10_000 }).toBe('idle')
    const detail = await bridge.detail(sessionId)
    expect(detail.permission).toMatchObject({ expectedMode: 'auto' })
    expect(detail.config?.find(option => option.category === 'mode')?.currentValue).toBe('auto')
  })

  it('records it when the Host carries that mode as the session’s own setting as well', async () => {
    // The Host's own shape for such a start: the configured mode goes with it as a choice of that mode would.
    const seen: Array<{ sessionId: string; mode: string; source?: string }> = []
    const { bridge, workspace } = await fakeAgentBridge(async input => void seen.push(input))
    const { sessionId } = await bridge.createTask({
      prompt: 'hi',
      requestId: 'host-shape',
      cwd: workspace,
      config: [{ configId: LADDER_MODE, value: 'auto' }],
      cliStartMode: 'auto',
    })
    expect(seen).toEqual([{ sessionId, mode: 'auto', requestId: 'host-shape', source: 'cli-default' }])
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 10_000 }).toBe('idle')
    expect((await bridge.detail(sessionId)).permission).toMatchObject({ expectedMode: 'auto' })
  })

  it('keeps the draft’s own pick, and records nothing when the configured mode is not wider', async () => {
    const seen: string[] = []
    const { bridge, workspace } = await fakeAgentBridge(async input => void seen.push(input.mode))
    const picked = await bridge.createTask({
      prompt: 'hi',
      requestId: 'picked',
      cwd: workspace,
      config: [{ configId: 'mode', value: 'auto-edit' }],
      cliStartMode: 'yolo',
    })
    await expect.poll(async () => (await bridge.detail(picked.sessionId)).summary.status, { timeout: 10_000 }).toBe('idle')
    expect((await bridge.detail(picked.sessionId)).permission).toMatchObject({ expectedMode: 'auto-edit' })
    const stricter = await bridge.createTask({ prompt: 'hi', requestId: 'stricter', cwd: workspace, cliStartMode: 'plan' })
    await expect.poll(async () => (await bridge.detail(stricter.sessionId)).summary.status, { timeout: 10_000 }).toBe('idle')
    expect((await bridge.detail(stricter.sessionId)).permission).toMatchObject({ expectedMode: 'plan' })
    expect(seen).toEqual([])
  })

  it('creates nothing when the widening cannot be recorded', async () => {
    const refuse = vi.fn(async () => {
      throw new Error('audit unavailable')
    })
    const { bridge, workspace } = await fakeAgentBridge(refuse)
    await expect(bridge.createTask({ prompt: 'hi', requestId: 'unrecorded', cwd: workspace, cliStartMode: 'auto' })).rejects.toThrow(
      'audit unavailable',
    )
    expect(refuse).toHaveBeenCalledOnce()
    expect(await bridge.listTasks()).toEqual([])
    // A Host that cannot record one at all never starts a session wider than the profile's own.
    const without = await fakeAgentBridge()
    await expect(
      without.bridge.createTask({ prompt: 'hi', requestId: 'no-record', cwd: without.workspace, cliStartMode: 'auto' }),
    ).rejects.toMatchObject({ status: 400, code: 'config-unsupported' })
    expect(await without.bridge.listTasks()).toEqual([])
  })
})
