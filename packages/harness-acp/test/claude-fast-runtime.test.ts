// Claude's paid fast mode through the runtime, against the fake Claude SDK: no network, no model, no person's own home.
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DriverTaskDetail, SessionConfigOption } from '@latch-code/protocol'
import type { Bridge, HarnessDriver, HarnessHostOptions } from '@latch-code/sdk'
import { createAcpAgentPlugin, forgetCommandLookups, resolveCommand, setCommandSearch, setLoginPrograms } from '../src/index.ts'
import { setClaudeQuery } from '../src/wires/claude.ts'
import { FakeQuery, MODELS } from './helpers/claude-query.ts'

const OFF = { fast_mode_state: 'off', fast_mode_disabled_reason: 'sdk_opt_in_required' }
const ON = { fast_mode_state: 'on' }
/** Claude's default has fast mode, `plain` has not, `quick` has. */
const LISTED = [
  { ...MODELS[0]!, supportsFastMode: true },
  { value: 'plain', displayName: 'Plain', resolvedModel: 'claude-plain-1' },
  { value: 'quick', displayName: 'Quick', resolvedModel: 'claude-quick-1', supportsFastMode: true },
]

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  setClaudeQuery(undefined)
  setCommandSearch(undefined)
  setLoginPrograms(undefined)
  forgetCommandLookups()
})

/** What the account allows, shared by every process; each process starts with fast mode off, as Claude does. */
interface Account {
  /** What a fresh process reports before anything is turned on. */
  start: Record<string, unknown>
  /** What Claude reports once asked to turn it on. */
  takes: Record<string, unknown>
}

class Claude extends FakeQuery {
  flag: unknown = false
  private readonly account: Account
  constructor(options: Record<string, unknown>, prompt: AsyncIterable<Record<string, unknown>>, account: Account) {
    super(options, prompt)
    this.account = account
  }
  private report() {
    return this.flag === true ? this.account.takes : this.account.start
  }
  override async initializationResult() {
    return { ...(await super.initializationResult()), models: LISTED, ...this.report() } as never
  }
  reinitialize() {
    return this.initializationResult()
  }
  override async applyFlagSettings(settings: Record<string, unknown>) {
    this.calls.push(['applyFlagSettings', settings])
    if ('fastMode' in settings) this.flag = settings.fastMode
  }
  override async getSettings() {
    return { applied: this.applied, effective: { fastMode: this.flag } } as never
  }
  flags() {
    return this.calls.flatMap(([name, settings]) =>
      name === 'applyFlagSettings' && 'fastMode' in (settings as object) ? [(settings as { fastMode: unknown }).fastMode] : [],
    )
  }
  /** Ends every prompt sent so far that is still open. */
  private ended = 0
  answerAll() {
    for (const prompt of this.prompts.slice(this.ended))
      this.out.push({ type: 'result', subtype: 'success', is_error: false, user_message_uuid: prompt.uuid, ...this.report() })
    this.ended = this.prompts.length
  }
}

let requests = 0
const rid = () => `fast-${++requests}`

async function computer() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-claude-fast-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const [bin, main, tmpRoot] = [join(root, 'bin'), join(root, 'main'), join(root, 'run-tmp')]
  for (const directory of [bin, main, tmpRoot]) await mkdir(directory, { mode: 0o700 })
  await writeFile(join(bin, 'claude'), `#!/bin/sh\nif [ "$1" = --version ]; then echo '2.1.358 (Claude Code)'; fi\n`)
  await chmod(join(bin, 'claude'), 0o755)
  setCommandSearch(() => [bin])
  setLoginPrograms(resolveCommand)
  forgetCommandLookups()
  const account: Account = { start: OFF, takes: ON }
  const queries: Claude[] = []
  setClaudeQuery(({ prompt, options }) => {
    const made = new Claude(options, prompt as AsyncIterable<Record<string, unknown>>, account)
    queries.push(made)
    return made
  })
  const drivers: HarnessDriver[] = []
  const nothing = () => {}
  await createAcpAgentPlugin(
    { id: 'claude', name: 'Claude', presetId: 'claude-agent', command: 'claude', args: [], env: {}, enabled: true },
    { cancelGraceMs: 2_000, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, log: nothing },
  ).activate({
    registerHarness: driver => void drivers.push(driver),
    registerProvider: nothing,
    registerTool: nothing,
    registerClientPanel: nothing,
    registerSkill: nothing,
    registerTransport: nothing,
    registerUiPanel: nothing,
    registerModelService: nothing,
    registerHarnessOffer: nothing,
    registerMethod: nothing,
    findCommand: () => undefined,
    settings: { get: () => undefined, secret: () => undefined },
    onDispose: dispose => void cleanups.push(dispose),
  })
  const driver = drivers[0]!
  const open = async () => {
    const bridge = driver.create({
      projects: () => [{ id: 'proj', folders: [{ id: 'main', path: main }] }],
      dataDir: join(root, 'data'),
      workspaceRoot: main,
      tmpRoot,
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
  const settled = async (bridge: Bridge, id: string): Promise<DriverTaskDetail> => {
    await vi.waitFor(
      async () => {
        for (const query of queries) query.answerAll()
        expect(['running', 'waiting-approval']).not.toContain((await bridge.detail(id)).summary.status)
      },
      { timeout: 8_000, interval: 10 },
    )
    return bridge.detail(id)
  }
  const create = async (bridge: Bridge, config?: Array<{ configId: string; value: string }>) => {
    const { launchHash } = await bridge.launchPreview!({ cwd: main, ...(config ? { config } : {}) })
    const { sessionId } = await bridge.createTask({
      prompt: 'hi',
      requestId: rid(),
      cwd: main,
      expectedLaunchHash: launchHash,
      ...(config ? { config } : {}),
    })
    expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
    return sessionId
  }
  return { account, queries, open, settled, create }
}

const fastOf = (options: readonly SessionConfigOption[] | undefined) => options?.find(option => option.id === 'fast')
const MODEL = (value: string) => [{ configId: 'model', value }]
const sent = (queries: Claude[]) => queries.flatMap(query => query.prompts).length

describe('Claude’s paid fast mode, which only the person turns on in the session', () => {
  it('is shown off to a draft on the model another session runs it on', async () => {
    const { open, create } = await computer()
    const bridge = await open()
    const other = await create(bridge, MODEL('quick'))
    await bridge.setConfig!(other, 'fast', 'on')
    expect(fastOf((await bridge.detail(other)).config)?.currentValue).toBe('on')
    const reported = bridge.catalogue!()!.perModel.find(entry => entry.model === 'quick')!
    expect(fastOf(reported.options)).toMatchObject({
      currentValue: 'off',
      options: [
        { value: 'off', name: '标准' },
        { value: 'on', unavailable: '会话开始后可以打开' },
      ],
    })
  })

  it('is not carried to a stopped session that is moved to the model another session runs it on', async () => {
    const { queries, open, settled, create } = await computer()
    let bridge = await open()
    const plain = await create(bridge, MODEL('plain'))
    const other = await create(bridge, MODEL('quick'))
    await bridge.setConfig!(other, 'fast', 'on')
    expect(fastOf((await bridge.detail(other)).config)?.currentValue).toBe('on')
    // Stopped: the next process resumes it on Claude's default, which has fast mode too.
    await bridge.close()
    bridge = await open()
    await bridge.setConfig!(plain, 'model', 'quick')
    const moved = await bridge.detail(plain)
    expect(fastOf(moved.config)?.currentValue).toBe('off')
    expect(moved.startChoices?.map(choice => [choice.configId, choice.value])).not.toContainEqual(['fast', 'on'])
    const before = queries.length
    await bridge.prompt(plain, 'again', rid())
    const after = await settled(bridge, plain)
    expect(after.summary.status).toBe('idle')
    expect(after.config?.find(option => option.id === 'model')?.currentValue).toBe('quick')
    expect(fastOf(after.config)?.currentValue).toBe('off')
    expect(queries.slice(before).flatMap(query => query.flags())).not.toContain(true)
  })

  it('starts no session with it, whoever asks', async () => {
    const { queries, open, create } = await computer()
    const bridge = await open()
    // Before and after the Harness's options are known.
    for (const config of [[{ configId: 'fast', value: 'on' }], [...MODEL('quick'), { configId: 'fast', value: 'on' }]]) {
      await expect(create(bridge, config)).rejects.toMatchObject({ status: 400, code: 'config-value-invalid' })
      if (!queries.length) await create(bridge, MODEL('quick'))
    }
    expect(await bridge.listTasks()).toHaveLength(1)
    expect(queries.flatMap(query => query.flags())).not.toContain(true)
  })

  it('is set again on the session the person set it on', async () => {
    const { queries, open, settled, create } = await computer()
    let bridge = await open()
    const sessionId = await create(bridge, MODEL('quick'))
    await bridge.setConfig!(sessionId, 'fast', 'on')
    await bridge.close()
    bridge = await open()
    await bridge.prompt(sessionId, 'again', rid())
    const after = await settled(bridge, sessionId)
    expect(after.summary.status).toBe('idle')
    expect(fastOf(after.config)?.currentValue).toBe('on')
    expect(queries.at(-1)!.flags()).toEqual([true])
  })

  it.each([
    [
      'does not turn it on again',
      { start: OFF, takes: { fast_mode_state: 'off', fast_mode_disabled_reason: 'extra_usage_disabled' } },
      'config-option-unverified',
    ],
    [
      'no longer offers it',
      { start: { fast_mode_state: 'off', fast_mode_disabled_reason: 'extra_usage_disabled' }, takes: ON },
      'config-option-unavailable',
    ],
  ] as const)('refuses the message before taking it when Claude %s after a resume', async (_why, account, code) => {
    const fixture = await computer()
    const { queries, open, settled, create } = fixture
    let bridge = await open()
    const sessionId = await create(bridge, MODEL('quick'))
    await bridge.setConfig!(sessionId, 'fast', 'on')
    await bridge.close()
    Object.assign(fixture.account, account)
    bridge = await open()
    const before = sent(queries)
    const rows = (await bridge.detail(sessionId)).messages.map(message => message.text)
    // Answered before the message is taken, so the client that sent it still has it.
    await expect(bridge.prompt(sessionId, 'keep me', rid())).rejects.toMatchObject({
      status: 409,
      code,
      message: expect.stringContaining('这条消息没有发出') as string,
    })
    expect((await bridge.detail(sessionId)).messages.map(message => message.text)).toEqual(rows)
    expect(sent(queries)).toBe(before)
    expect(queries.at(-1)!.flag).not.toBe(true)
    // Said so, the next send goes at standard speed.
    await bridge.prompt(sessionId, 'keep me', rid())
    expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
    expect(sent(queries)).toBe(before + 1)
    expect(queries.at(-1)!.flag).not.toBe(true)
  })
})
