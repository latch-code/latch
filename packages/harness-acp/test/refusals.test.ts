import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { serviceChoice, type AttachmentRef, type DriverTaskDetail } from '@latch-code/protocol'
import type { Bridge, CreateTaskInput, HarnessDriver, HarnessHostOptions, HarnessPlugin, ModelRoute } from '@latch-code/sdk'
import { FAKE_ACP_AGENT, writeFakeHistory } from '@latch-code/testkit'
import {
  createAcpAgentPlugin,
  forgetCommandLookups,
  setCommandSearch,
  setLoginPrograms,
  type AcpAgentOptions,
  type AgentRecord,
} from '../src/index.ts'
import { alive, settled, until, type FakeLogEntry } from './helpers/fake-bridge.ts'
import { storedState } from './helpers/stored.ts'

// What the driver refuses, one refusal to a test: the action a person or the Host takes, the status and code it is
// answered with, and that the session is as it was. A refusal of a turn that was already accepted is not an answer to
// the request: it is the turn's failure, whose row carries the code and no HTTP status.

const FAST: AcpAgentOptions = { cancelGraceMs: 300, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, log: () => {} }
/** The fake agent with options as codex-acp reports them, for a definition of the `codex` preset. */
const CODEX = {
  FAKE_ACP_CONFIG: 'options',
  FAKE_ACP_MODES: 'read-only,workspace-write,agent-full-access',
  FAKE_ACP_INITIAL_MODE: 'read-only',
  FAKE_ACP_EFFORT_BY_MODEL: '1',
}

let requests = 0
const rid = () => `refusal-${++requests}`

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
    for (const dispose of disposers.toReversed()) await dispose()
  })
  return drivers[0]
}

/**
 * The fake ACP agent behind the real driver, as `fakeAgent` of the helpers builds it, with what these refusals need
 * besides: a definition of a preset or with other arguments, and what the Host hands a driver.
 */
async function fixture(
  env: Record<string, string> = {},
  definition: Partial<AgentRecord> = {},
  options: AcpAgentOptions = {},
  host: Partial<HarnessHostOptions> = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'latch-acp-refusal-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const tmpRoot = join(root, 'run-tmp')
  const logFile = join(root, 'agent.log')
  await mkdir(workspace)
  await mkdir(tmpRoot, { mode: 0o700 })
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
      { ...FAST, ...options },
    ),
  )
  const log = async (): Promise<FakeLogEntry[]> =>
    (await readFile(logFile, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as FakeLogEntry)
  return {
    root,
    workspace,
    dataDir,
    async open(): Promise<Bridge> {
      const bridge = driver.create({
        ...host,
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
      })
      onTestFinished(() => bridge.close())
      await bridge.start()
      return bridge
    },
    /** A start as the Host makes one: the fingerprint of the preview for the same choices goes with it. */
    async create(bridge: Bridge, input: Partial<CreateTaskInput> & { prompt: string }): Promise<{ sessionId: string }> {
      const { launchHash } = await bridge.launchPreview!({
        cwd: workspace,
        ...(input.modelRoute ? { modelRoute: input.modelRoute } : {}),
        ...(input.config ? { config: input.config } : {}),
      })
      return bridge.createTask({ requestId: rid(), cwd: workspace, expectedLaunchHash: launchHash, ...input })
    },
    /** A session whose first turn is over. */
    async idle(bridge: Bridge, prompt = 'echo hi'): Promise<string> {
      const { sessionId } = await this.create(bridge, { prompt })
      expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
      return sessionId
    },
    log,
    /** The requests of that method the agent has read. */
    received: async (method: string) => (await log()).filter(entry => entry.event === 'recv' && entry.method === method),
    /** The processes of the agent that were started. */
    started: async () => (await log()).filter(entry => entry.event === 'start').map(entry => entry.pid),
  }
}

/** What a session shows and runs on: compared before and after a refusal. */
const shown = (detail: DriverTaskDetail) => ({
  status: detail.summary.status,
  rows: detail.messages.map(message => [message.id, message.role, message.state ?? '', message.text]),
  config: detail.config?.map(option => [option.id, option.currentValue]),
  approvals: detail.approvals.map(approval => approval.id),
})

/** The failure rows of a session, each with the code of what its turn failed on. */
const failures = (detail: DriverTaskDetail) =>
  detail.messages.filter(message => message.role === 'system' && message.state === 'failed').map(message => message.errorCode)

/** The turn failed on that code, and the agent was never given the prompt. */
const refusedUnsent = async (agent: Awaited<ReturnType<typeof fixture>>, bridge: Bridge, sessionId: string, code: string) => {
  const detail = await settled(bridge, sessionId)
  expect(detail.summary.status).toBe('failed')
  expect(failures(detail)).toEqual([code])
  expect(await agent.received('session/prompt')).toEqual([])
  return detail
}

/** A session started on a model service by a driver the Host gave no gateway. */
const routedWithoutGateway = async () => {
  const agent = await fixture(CODEX, { presetId: 'codex' })
  const bridge = await agent.open()
  const modelRoute: ModelRoute = { providerId: 'svc', model: 'served', wire: 'responses', origin: 'http://127.0.0.1:9' }
  const { sessionId } = await agent.create(bridge, { prompt: 'echo hi', modelRoute })
  return { agent, bridge, sessionId }
}

describe('requests the driver refuses before anything changes', () => {
  it('refuses a start or a turn without text, or with more than it takes (invalid-prompt)', async () => {
    const agent = await fixture()
    const bridge = await agent.open()
    const sessionId = await agent.idle(bridge)
    const before = shown(await bridge.detail(sessionId))
    const refusal = { status: 400, code: 'invalid-prompt' }
    await expect(agent.create(bridge, { prompt: '   ' })).rejects.toMatchObject(refusal)
    await expect(agent.create(bridge, { prompt: 'x'.repeat(1_000_001) })).rejects.toMatchObject(refusal)
    await expect(bridge.prompt(sessionId, '', rid())).rejects.toMatchObject(refusal)
    await expect(bridge.prompt(sessionId, 'x'.repeat(1_000_001), rid())).rejects.toMatchObject(refusal)
    expect((await bridge.listTasks()).map(task => task.id)).toEqual([sessionId])
    expect(shown(await bridge.detail(sessionId))).toEqual(before)
    expect(await agent.received('session/prompt')).toHaveLength(1)
  })

  it('refuses a start or a turn that does not say which request it is (invalid-request-id)', async () => {
    const agent = await fixture()
    const bridge = await agent.open()
    const sessionId = await agent.idle(bridge)
    const before = shown(await bridge.detail(sessionId))
    const refusal = { status: 400, code: 'invalid-request-id' }
    await expect(agent.create(bridge, { prompt: 'echo again', requestId: '' })).rejects.toMatchObject(refusal)
    await expect(bridge.prompt(sessionId, 'echo again', 'r'.repeat(257))).rejects.toMatchObject(refusal)
    expect((await bridge.listTasks()).map(task => task.id)).toEqual([sessionId])
    expect(shown(await bridge.detail(sessionId))).toEqual(before)
    expect(await agent.received('session/prompt')).toHaveLength(1)
  })

  it('refuses a start in a conversation mode that does not exist (invalid-mode)', async () => {
    const agent = await fixture()
    const bridge = await agent.open()
    // A value no client of this version sends: what an older or other client might.
    const input = { prompt: 'echo hi', mode: 'both' } as unknown as CreateTaskInput
    await expect(agent.create(bridge, input)).rejects.toMatchObject({ status: 400, code: 'invalid-mode' })
    expect(await bridge.listTasks()).toEqual([])
    expect(await agent.started()).toEqual([])
  })

  it('refuses an answer to an approval that is neither allow nor reject, and goes on waiting (invalid-decision)', async () => {
    const agent = await fixture()
    const bridge = await agent.open()
    const { sessionId } = await agent.create(bridge, { prompt: 'permission' })
    const waiting = await until(bridge, sessionId, detail => detail.approvals.length === 1)
    const [approval] = waiting.approvals
    const answer = 'maybe' as unknown as 'allow'
    await expect(bridge.decide(approval.id, answer)).rejects.toMatchObject({ status: 400, code: 'invalid-decision' })
    expect(bridge.approvals().map(item => item.id)).toEqual([approval.id])
    expect(shown(await bridge.detail(sessionId))).toEqual(shown(waiting))
    expect((await agent.log()).filter(entry => entry.event === 'answer')).toEqual([])
    // The same approval still takes a real answer.
    expect(await bridge.decide(approval.id, 'reject')).toBe(true)
    expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
  })

  it('refuses everything once it is closed, and the sessions are there for the next start (runtime-closed)', async () => {
    const agent = await fixture({ FAKE_ACP_CONFIG: 'options' })
    const bridge = await agent.open()
    const sessionId = await agent.idle(bridge)
    const before = shown(await bridge.detail(sessionId))
    await bridge.close()
    const refusal = { status: 503, code: 'runtime-closed' }
    await expect(
      bridge.createTask({ prompt: 'echo hi', requestId: rid(), cwd: agent.workspace, expectedLaunchHash: 'a'.repeat(64) }),
    ).rejects.toMatchObject(refusal)
    await expect(bridge.prompt(sessionId, 'echo again', rid())).rejects.toMatchObject(refusal)
    await expect(bridge.setConfig!(sessionId, 'model', 'large')).rejects.toMatchObject(refusal)
    await expect(bridge.readCatalogue!({ auto: false })).rejects.toMatchObject(refusal)
    expect(await agent.received('session/prompt')).toHaveLength(1)
    const reopened = await agent.open()
    expect((await reopened.listTasks()).map(task => task.id)).toEqual([sessionId])
    expect(shown(await reopened.detail(sessionId))).toEqual(before)
  })

  it('hands no session to the terminal once it is closed (agent-closed)', async () => {
    const agent = await fixture(CODEX, { presetId: 'codex' })
    const bridge = await agent.open()
    const sessionId = await agent.idle(bridge)
    const before = shown(await bridge.detail(sessionId))
    await bridge.close()
    await expect(bridge.prepareTerminalResume!(sessionId)).rejects.toMatchObject({ status: 503, code: 'agent-closed' })
    // Nothing was handed over: the next start has the session as it was, and can hand it over.
    const reopened = await agent.open()
    expect(shown(await reopened.detail(sessionId))).toEqual(before)
    expect((await reopened.prepareTerminalResume!(sessionId)).command).toMatch(/^codex resume \S+$/u)
  })

  it('hands no session to the terminal before its first turn was sent (terminal-resume-unstarted)', async () => {
    const agent = await fixture(CODEX, { presetId: 'codex' })
    const bridge = await agent.open()
    // A session that holds only what came before it, as a fork or an import does until its first message.
    const { sessionId } = await agent.create(bridge, { prompt: '', seed: 'Earlier conversation\n' })
    const before = shown(await bridge.detail(sessionId))
    await expect(bridge.prepareTerminalResume!(sessionId)).rejects.toMatchObject({ status: 409, code: 'terminal-resume-unstarted' })
    expect(shown(await bridge.detail(sessionId))).toEqual(before)
    expect(await agent.started()).toEqual([])
    // It was not marked as handed over either: its first turn starts it here.
    await bridge.prompt(sessionId, 'echo first', rid())
    expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
    expect((await bridge.prepareTerminalResume!(sessionId)).command).toMatch(/^codex resume \S+$/u)
  })

  it('reads no options for a model the harness did not list (catalogue-model-unknown)', async () => {
    const agent = await fixture({ FAKE_ACP_CONFIG: 'options' })
    const bridge = await agent.open()
    expect(await bridge.readCatalogue!({ auto: false })).toEqual({ ran: true })
    const before = { catalogue: bridge.catalogue!(), read: bridge.catalogueRead!(), started: await agent.started() }
    expect(before.catalogue?.options.find(option => option.category === 'model')?.options.map(item => item.value)).toEqual([
      'small',
      'large',
    ])
    await expect(bridge.readCatalogue!({ auto: false, model: 'huge' })).rejects.toMatchObject({
      status: 400,
      code: 'catalogue-model-unknown',
    })
    expect({ catalogue: bridge.catalogue!(), read: bridge.catalogueRead!(), started: await agent.started() }).toEqual(before)
  })

  it('keeps a read that found nothing to choose from as failed, with no list (catalogue-empty)', async () => {
    // An agent that reports neither modes, models nor options.
    const agent = await fixture()
    const bridge = await agent.open()
    // The read itself ran; what it found is kept, so a draft does not start the agent again for it.
    expect(await bridge.readCatalogue!({ auto: false })).toEqual({ ran: true })
    expect(bridge.catalogueRead!()?.last?.ok).toBe(false)
    expect(bridge.catalogue!()).toBeUndefined()
    expect(await bridge.readCatalogue!({ auto: true })).toEqual({ ran: false })
    expect(await bridge.listTasks()).toEqual([])
    const [pid] = await agent.started()
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000, interval: 10 })
    expect(await agent.started()).toHaveLength(1)
    // The code is what the next Host start reads from the store.
    await vi.waitFor(
      async () => expect((await storedState(agent.dataDir)).catalogueRead).toMatchObject({ ok: false, code: 'catalogue-empty' }),
      {
        timeout: 5_000,
        interval: 20,
      },
    )
  })

  it('moves no session to a model service when the harness only runs its own models (model-route-locked)', async () => {
    const agent = await fixture({ FAKE_ACP_CONFIG: 'options' })
    const bridge = await agent.open()
    const sessionId = await agent.idle(bridge)
    const before = shown(await bridge.detail(sessionId))
    const route: ModelRoute = { providerId: 'svc', model: 'served', wire: 'responses', origin: 'http://127.0.0.1:9' }
    await expect(bridge.setConfig!(sessionId, 'model', serviceChoice(route), { route })).rejects.toMatchObject({
      status: 409,
      code: 'model-route-locked',
      // The Host records the change as certainly not applied.
      details: { configOutcome: 'not-sent' },
    })
    expect(shown(await bridge.detail(sessionId))).toEqual(before)
    expect(await agent.received('session/set_config_option')).toEqual([])
    expect(await agent.started()).toHaveLength(1)
  })

  it('moves no session to a model service without the route the Host resolved for it (model-route-invalid)', async () => {
    const agent = await fixture(CODEX, { presetId: 'codex' })
    const bridge = await agent.open()
    const sessionId = await agent.idle(bridge)
    const before = shown(await bridge.detail(sessionId))
    const choice = serviceChoice({ providerId: 'svc', model: 'served' })
    const refusal = { status: 400, code: 'model-route-invalid', details: { configOutcome: 'not-sent' } }
    await expect(bridge.setConfig!(sessionId, 'model', choice)).rejects.toMatchObject(refusal)
    // Nor with a route for another model than the one chosen.
    const other: ModelRoute = { providerId: 'svc', model: 'another', wire: 'responses', origin: 'http://127.0.0.1:9' }
    await expect(bridge.setConfig!(sessionId, 'model', choice, { route: other })).rejects.toMatchObject(refusal)
    expect(shown(await bridge.detail(sessionId))).toEqual(before)
    expect(await agent.received('session/set_config_option')).toEqual([])
    expect(await agent.started()).toHaveLength(1)
  })

  it('says the agent exited when it dies over a change of setting, and keeps the setting it had (agent-exited)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-acp-answer-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const answer = join(root, 'answer')
    const agent = await fixture({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'resume', FAKE_ACP_CONFIG_ANSWER_FILE: answer })
    const bridge = await agent.open()
    const sessionId = await agent.idle(bridge)
    const before = shown(await bridge.detail(sessionId))
    await writeFile(answer, 'exit-before-take')
    await expect(bridge.setConfig!(sessionId, 'model', 'large')).rejects.toMatchObject({ status: 503, code: 'agent-exited' })
    await rm(answer)
    expect(shown(await bridge.detail(sessionId))).toEqual(before)
    // The session is not lost with its process: the next turn starts another and runs on the model it shows.
    await bridge.prompt(sessionId, 'echo again', rid())
    const after = await settled(bridge, sessionId)
    expect(after.summary.status).toBe('idle')
    expect(after.config?.find(option => option.id === 'model')?.currentValue).toBe('small')
    expect(await agent.started()).toHaveLength(2)
  })

  it("refuses a list of the harness's own sessions that is not one, and brings nothing in (agent-protocol)", async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-acp-history-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    // More rows on one page than a page may hold.
    const history = await writeFakeHistory(
      root,
      Array.from({ length: 1001 }, (_, index) => ({ sessionId: `old-${index}`, cwd: root, updates: [] })),
    )
    const agent = await fixture(
      { ...CODEX, FAKE_ACP_CAPS: 'list,load,resume,close', FAKE_ACP_LIST_PAGE: '1001', FAKE_ACP_HISTORY_FILE: history },
      { presetId: 'codex' },
    )
    const bridge = await agent.open()
    await expect(bridge.listExternalSessions!()).rejects.toMatchObject({ status: 502, code: 'agent-protocol' })
    expect(await bridge.listTasks()).toEqual([])
    expect(await agent.received('session/load')).toEqual([])
    // The process started for the listing does not stay.
    const [pid] = await agent.started()
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000, interval: 10 })
  })

  it('starts nothing for a definition of a preset Latch no longer has (harness-retired)', async () => {
    const agent = await fixture({}, { presetId: 'gemini' })
    const bridge = await agent.open()
    const refusal = { status: 409, code: 'harness-retired' }
    await expect(bridge.launchPreview!({ cwd: agent.workspace })).rejects.toMatchObject(refusal)
    await expect(
      bridge.createTask({ prompt: 'echo hi', requestId: rid(), cwd: agent.workspace, expectedLaunchHash: 'a'.repeat(64) }),
    ).rejects.toMatchObject(refusal)
    await expect(bridge.readCatalogue!({ auto: false })).rejects.toMatchObject(refusal)
    expect(await bridge.listTasks()).toEqual([])
    expect(await agent.started()).toEqual([])
  })

  it('refuses a definition that writes an argument Latch sets itself, and takes it without (agent-args-reserved)', () => {
    const definition: AgentRecord = { id: 'codex', name: 'Codex', presetId: 'codex', command: 'codex', args: [], env: {}, enabled: true }
    let thrown: unknown
    try {
      createAcpAgentPlugin({ ...definition, args: ['app-server'] })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({ status: 400, code: 'agent-args-reserved' })
    expect(createAcpAgentPlugin({ ...definition, args: ['--profile', 'work'] }).name).toEqual(expect.any(String))
  })
})

describe('turns the driver refuses before they reach the agent', () => {
  it.each<{ code: string; env: Record<string, string>; choice: { configId: string; value: string }; runsOn: [string, string] }>([
    { code: 'mode-unavailable', env: {}, choice: { configId: 'mode', value: 'yolo' }, runsOn: ['mode', 'read-only'] },
    { code: 'config-option-unavailable', env: {}, choice: { configId: 'effort', value: 'extreme' }, runsOn: ['effort', 'low'] },
    {
      code: 'config-option-unverified',
      env: { FAKE_ACP_IGNORE_CONFIG: 'effort' },
      choice: { configId: 'effort', value: 'high' },
      runsOn: ['effort', 'low'],
    },
    {
      code: 'model-unverified',
      env: { FAKE_ACP_IGNORE_CONFIG: 'model' },
      choice: { configId: 'model', value: 'large' },
      runsOn: ['model', 'small'],
    },
  ])("sends no first message on a draft's choice the agent does not have or take ($code)", async ({ code, env, choice, runsOn }) => {
    const agent = await fixture({ ...CODEX, ...env }, { presetId: 'codex' })
    const bridge = await agent.open()
    const { sessionId } = await agent.create(bridge, { prompt: 'echo hi', config: [choice] })
    const refused = await refusedUnsent(agent, bridge, sessionId, code)
    // The session shows what the next send runs on, not what was asked for.
    expect(refused.config?.map(option => [option.id, option.currentValue])).toContainEqual(runsOn)
    // The choice is gone with the refusal: the next send goes out, on what the session shows.
    await bridge.prompt(sessionId, 'echo again', rid())
    const sent = await settled(bridge, sessionId)
    expect(sent.summary.status).toBe('idle')
    expect(sent.config?.map(option => [option.id, option.currentValue])).toContainEqual(runsOn)
    expect(await agent.received('session/prompt')).toHaveLength(1)
  })

  it('stops an agent that does not answer its start in time, and opens no session with it (agent-handshake-timeout)', async () => {
    const agent = await fixture({ FAKE_ACP_INIT_SILENT: '1' }, {}, { requestTimeoutMs: 400 })
    const bridge = await agent.open()
    const { sessionId } = await agent.create(bridge, { prompt: 'echo hi' })
    const refused = await refusedUnsent(agent, bridge, sessionId, 'agent-handshake-timeout')
    expect(await agent.received('session/new')).toEqual([])
    // The message is kept for a retry, and the process is not left behind.
    expect(refused.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual(['echo hi'])
    const [pid] = await agent.started()
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000, interval: 10 })
  })

  it('starts no fourth process after three crashes in a row (agent-paused)', async () => {
    const agent = await fixture()
    const bridge = await agent.open()
    for (let crash = 0; crash < 3; crash++) {
      const { sessionId } = await agent.create(bridge, { prompt: 'crash' })
      expect((await settled(bridge, sessionId)).summary.status).toBe('failed')
    }
    expect(await agent.started()).toHaveLength(3)
    const { sessionId } = await agent.create(bridge, { prompt: 'echo hi' })
    const detail = await settled(bridge, sessionId)
    expect(detail.summary.status).toBe('failed')
    expect(failures(detail)).toEqual(['agent-paused'])
    expect(await agent.started()).toHaveLength(3)
    expect(await agent.received('session/prompt')).toHaveLength(3)
  })

  it('sends no turn whose attachments are more than one turn takes (attachments-too-large)', async () => {
    // Eight pictures of eight megabytes each, as the Host reads them for the agent.
    const picture = 'A'.repeat(8 * 1024 * 1024)
    const agent = await fixture(
      { FAKE_ACP_CAPS: 'images' },
      {},
      {},
      { readAttachment: async () => ({ type: 'image', mimeType: 'image/png', data: picture }) },
    )
    const bridge = await agent.open()
    const attachments = Array.from({ length: 8 }, (_, index): AttachmentRef => ({
      id: `abcdefghijklmnopqrstu${index}`,
      name: `picture-${index}.png`,
      mime: 'image/png',
      kind: 'image',
      size: 6 * 1024 * 1024,
      sha256: 'a'.repeat(64),
    }))
    const { sessionId } = await agent.create(bridge, { prompt: 'echo hi', attachments })
    const refused = await refusedUnsent(agent, bridge, sessionId, 'attachments-too-large')
    // The message keeps what was attached, for the person to send fewer.
    expect(refused.messages.find(message => message.role === 'user')?.attachments).toHaveLength(8)
  })

  it('starts no agent for a model service while Latch cannot forward to it (model-gateway-unavailable)', async () => {
    const { agent, bridge, sessionId } = await routedWithoutGateway()
    const refused = await refusedUnsent(agent, bridge, sessionId, 'model-gateway-unavailable')
    expect(await agent.started()).toEqual([])
    // The session stays on the service it was started for.
    expect(refused.summary.modelRoute).toMatchObject({ providerId: 'svc', model: 'served' })
  })

  it('hands no session that runs through Latch to the terminal (terminal-resume-routed)', async () => {
    const { bridge, sessionId } = await routedWithoutGateway()
    const before = shown(await settled(bridge, sessionId))
    await expect(bridge.prepareTerminalResume!(sessionId)).rejects.toMatchObject({ status: 409, code: 'terminal-resume-routed' })
    expect(shown(await bridge.detail(sessionId))).toEqual(before)
  })

  it('sends no question to a helper whose text-only guard is not proven (agent-consultation-guard)', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'latch-acp-dsh-'))
    onTestFinished(() => rm(bin, { recursive: true, force: true }))
    // The fake agent under the name and version of the one harness that takes text-only consultations.
    const command = join(bin, 'dsh')
    await writeFile(
      command,
      `#!/bin/sh\nif [ "$1" = --version ]; then echo 0.2.2-rc.5; exit 0; fi\nexec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"\n`,
    )
    await chmod(command, 0o755)
    setLoginPrograms(name => (name === 'dsh' ? command : undefined))
    setCommandSearch(() => [dirname(command)])
    onTestFinished(() => {
      setCommandSearch(undefined)
      setLoginPrograms(undefined)
      forgetCommandLookups()
    })
    const agent = await fixture(
      { FAKE_ACP_PROCESS_MODE: '1', FAKE_ACP_CONSULTATION_PROOF: 'missing', FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'resume,close' },
      { command, args: ['--profile', 'acp'], presetId: 'dsh', confirmedCommand: command },
    )
    const bridge = await agent.open()
    expect(bridge.canReceiveConsultation?.()).toBe(true)
    const recordConsultationGuard = vi.fn(async () => {})
    const { sessionId } = await agent.create(bridge, {
      prompt: 'echo withheld',
      agentContext: { agent: { customAgentId: 'agt_refusal' }, instructions: '', revision: 'a'.repeat(64) },
      consultation: true,
      recordConsultationGuard,
      authorizeConsultation: () => {},
    })
    await refusedUnsent(agent, bridge, sessionId, 'agent-consultation-guard')
    // Nothing went on record as delivered either.
    expect(recordConsultationGuard).not.toHaveBeenCalled()
  })
})
