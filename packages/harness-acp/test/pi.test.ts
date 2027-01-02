import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  FAKE_PI_AGENT,
  formatTranscript,
  readReplayStatus,
  REPLAY_AGENT,
  replayEnv,
  startFakeModels,
  type ReplayEntry,
  type ReplayHeader,
} from '@latch-code/testkit'
import {
  agentProbePreview,
  createAcpAgentPlugin,
  forgetCommandLookups,
  probeAgent,
  setCommandSearch,
  setLoginPrograms,
  type AgentRecord,
} from '../src/index.ts'
import { GENERATIVE_UI_FENCE_HINT, MAX_SESSION_SKILLS_BYTES, readSessionSkills } from '@latch-code/protocol'
import type { HarnessHostOptions, ModelGateway, ModelRoute } from '@latch-code/sdk'
import { FORK_METHOD, RPC, RpcError, STEER_METHOD } from '../src/protocol.ts'
import { forkPlan, PiWire, stopsRetry } from '../src/wires/pi.ts'
import { ConnectionClosed, RequestTimeout } from '../src/wires/process.ts'
import { ForkRefused } from '../src/wires/types.ts'
import { activate, fakePrograms, openBridge, replayTranscript } from './helpers/replay.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  setCommandSearch(undefined)
  setLoginPrograms(undefined)
  forgetCommandLookups()
})

/** Shaped like a model key, and built here so the file holds none. */
const KEY = ['sk', 'ant', 'api03', 'a'.repeat(40)].join('-')
const FILE = '/home/replay/.pi/agent/sessions/--workspace--/2026-01-01T00-00-00-000Z_1.jsonl'
const MODEL = { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', provider: 'anthropic', reasoning: true, contextWindow: 200000 }
const STATE = { model: MODEL, thinkingLevel: 'medium', isStreaming: false, sessionFile: FILE, sessionId: '1', messageCount: 0 }

const out = (method: string, params?: Record<string, unknown>): ReplayEntry => ({
  type: 'expect_outbound',
  frame: { kind: 'request', method, ...(params ? { params } : {}) },
})
const answer = (method: string, result?: unknown): ReplayEntry => ({
  type: 'emit_inbound',
  frame: { kind: 'response', method, ...(result === undefined ? {} : { result }) },
})
const event = (method: string, params?: Record<string, unknown>): ReplayEntry => ({
  type: 'emit_inbound',
  frame: { kind: 'notification', method, ...(params ? { params } : {}) },
})
/** Latch's permission extension found among pi's commands and asked for its level, which it reports as a status. */
function gateRead(level: string, args = '', commands: unknown[] = []): ReplayEntry[] {
  return [
    out('get_commands'),
    answer('get_commands', {
      commands: [
        ...commands,
        {
          name: 'latch-permission',
          source: 'extension',
          sourceInfo: { path: '<tmp>/latch-permission.ts', source: 'cli', scope: 'temporary', origin: 'top-level' },
        },
      ],
    }),
    ...gateSet(level, args),
  ]
}
/** The extension's command as the wire sends it, and the level it reports. */
function gateSet(level: string, args = ''): ReplayEntry[] {
  return [
    out('prompt', { message: `/latch-permission${args ? ` ${args}` : ''}` }),
    event('extension_ui_request', { id: `status-${level}`, method: 'setStatus', statusKey: 'latch-permission', statusText: level }),
    answer('prompt', { disposition: 'handled' }),
  ]
}
/** A pi process starting and opening the session it started with. */
const openedWith = (commands: unknown[] = []): ReplayEntry[] => [
  out('get_state'),
  answer('get_state', STATE),
  out('clear_queue'),
  answer('clear_queue', { steering: [], followUp: [] }),
  out('get_state'),
  answer('get_state', STATE),
  out('get_available_models'),
  answer('get_available_models', { models: [MODEL] }),
  out('get_available_thinking_levels'),
  answer('get_available_thinking_levels', { levels: ['off', 'low', 'medium', 'high'] }),
  ...gateRead('ask', '', commands),
]
const opened = openedWith()
const counted: ReplayEntry[] = [out('get_session_stats'), answer('get_session_stats', { tokens: { input: 10, output: 2 }, cost: 0.001 })]
/** Read after every turn: where pi is, and the session's usage. */
const readIn = (state: unknown): ReplayEntry[] => [out('get_state'), answer('get_state', state), ...counted]
const stats = readIn(STATE)

async function transcript(scenario: string, steps: ReplayHeader['steps'], entries: ReplayEntry[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'latch-pi-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const path = join(root, `${scenario}.ndjson`)
  const header: ReplayHeader = {
    type: 'transcript_start',
    harness: 'pi',
    protocol: 'pi-rpc',
    version: 1,
    scenario,
    source: 'hand-written',
    agent: { name: 'pi', version: '1.5.0' },
    basis: ['pi 1.5.0 packages/coding-agent/docs/rpc.md'],
    steps,
  }
  await writeFile(path, formatTranscript({ header, entries }))
  return path
}

async function piFixture(entries: ReplayEntry[], host: Pick<HarnessHostOptions, 'readAttachment'> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-commands-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const marks = join(root, 'marks')
  const bin = join(root, 'bin')
  await mkdir(marks)
  await fakePrograms(bin, marks)
  setCommandSearch(() => [bin])
  const status = join(root, 'status.json')
  const record: AgentRecord = {
    id: 'pi',
    name: 'pi',
    presetId: 'pi',
    command: process.execPath,
    args: [REPLAY_AGENT],
    env: replayEnv({ transcript: await transcript('public_commands', [], entries), status, workspace: root }),
    enabled: true,
  }
  const driver = await activate(createAcpAgentPlugin(record, { stopGraceMs: 300, requestTimeoutMs: 5_000, log: () => {} }), cleanups)
  const bridge = await openBridge(driver, { dataDir: join(root, 'data'), workspace: root, tmpRoot: join(root, 'tmp') }, cleanups, host)
  // Catalogue tests read the settled turn, regardless of how long the replay process took to start.
  // Arm the notification before reading so settlement during detail() cannot be missed.
  const settledDetail = async (sessionId: string) => {
    let changed: (() => void) | undefined
    const unsubscribe = bridge.subscribe(id => {
      if (id === sessionId || id === undefined) changed?.()
    })
    try {
      for (;;) {
        const nextChange = new Promise<void>(resolve => {
          changed = resolve
        })
        const detail = await bridge.detail(sessionId)
        if (detail.summary.status !== 'running') {
          expect(detail.summary.status).toBe('idle')
          return detail
        }
        await nextChange
      }
    } finally {
      unsubscribe()
    }
  }
  return { root, bridge, status, settledDetail }
}

const commandReply = (message: string, state: unknown = STATE): ReplayEntry[] => [
  out('prompt', { message }),
  answer('prompt', { disposition: 'started' }),
  event('agent_start'),
  event('message_start', { message: { role: 'assistant', content: [] } }),
  event('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], stopReason: 'stop' } }),
  event('agent_end', { messages: [], willRetry: false }),
  event('agent_settled', { aborted: false }),
  ...readIn(state),
]

describe('pi retries through the gateway', () => {
  it('stops every retry pi would make of a routed model error but a full queue at the Host, and none of its own', () => {
    expect(stopsRetry(true, '500: {"message":"The server had an error"}')).toBe(true)
    expect(stopsRetry(true, '429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}')).toBe(true)
    expect(stopsRetry(true, undefined)).toBe(true)
    expect(stopsRetry(true, '429 {"type":"error","error":{"type":"rate_limit_error","message":"queued","code":"gateway-busy"}}')).toBe(
      false,
    )
    expect(stopsRetry(false, '500: {"message":"The server had an error"}')).toBe(false)
  })
})

describe('pi over its own RPC', () => {
  it('identifies the declared edit diff without treating unrelated content as a safe replacement', async () => {
    const diff = '-1 PI_OLD_FILE_BODY\n+1 PI_NEW_FILE_BODY'
    const path = await transcript(
      'file_output',
      [{ step: 'prompt', text: 'Edit the fixture' }, { step: 'settle' }],
      [
        ...opened,
        out('prompt', { message: 'Edit the fixture' }),
        answer('prompt', { disposition: 'started' }),
        event('agent_start'),
        event('tool_execution_start', {
          toolCallId: 'edit-file',
          toolName: 'edit',
          args: { path: 'notes.txt', oldText: 'PI_OLD_FILE_BODY', newText: 'PI_NEW_FILE_BODY' },
        }),
        event('tool_execution_end', {
          toolCallId: 'edit-file',
          toolName: 'edit',
          isError: false,
          result: { details: { diff }, content: [{ type: 'text', text: 'Unclassified duplicate: PI_NEW_FILE_BODY' }] },
        }),
        event('agent_end', { messages: [], willRetry: false }),
        event('agent_settled', { aborted: false }),
        ...stats,
      ],
    )
    const { detail } = await replayTranscript(path, cleanups)
    const message = detail.messages.find(item => item.tool?.kind === 'edit')!
    expect(message).toMatchObject({ state: 'completed', text: diff, tool: { output: diff, outputWithoutFiles: '' } })
    expect(message.tool!.input).toContain('PI_NEW_FILE_BODY')
  })

  it('offers pi only fence guidance, leaving native commands and stored user text intact', async () => {
    const entries = [
      ...openedWith([{ name: 'inspect', source: 'extension' }]),
      ...commandReply('/inspect'),
      ...commandReply(GENERATIVE_UI_FENCE_HINT + '\n\nChart'),
    ]
    const { bridge, root, status, settledDetail } = await piFixture(entries)
    const { sessionId } = await bridge.createTask({ prompt: '/inspect', requestId: 'first', cwd: root, generativeUi: true })
    await settledDetail(sessionId)
    await bridge.prompt(sessionId, 'Chart', 'next', { generativeUi: true })
    const done = await settledDetail(sessionId)
    expect(done.messages.filter(row => row.role === 'user').map(row => row.text)).toEqual(['/inspect', 'Chart'])
    expect(readReplayStatus(status)).toMatchObject({ cursor: entries.length, total: entries.length })
  })

  it('lists a project command when a session warms before the first message', async () => {
    const entries = openedWith([{ name: 'plan-note', source: 'prompt' }])
    const { bridge, root, status } = await piFixture(entries)
    const { sessionId } = await bridge.createTask({ prompt: '', seed: 'Earlier conversation', requestId: 'seed', cwd: root })
    expect(await bridge.warm!(sessionId)).toBe(true)
    const detail = await bridge.detail(sessionId)
    expect(detail.commands).toContainEqual({ name: 'plan-note' })
    expect(detail.messages).toEqual([])
    expect(readReplayStatus(status)).toMatchObject({ cursor: entries.length, total: entries.length })
  })

  it('publishes bounded public extension, prompt and skill commands without private gate or resource paths', async () => {
    const commands = [
      {
        name: 'inspect',
        source: 'extension',
        description: 'Inspect the public plan',
        sourceInfo: { path: '/private-resource/not-for-clients' },
      },
      { name: 'plan-note', source: 'prompt', description: 'Expand the plan' },
      { name: 'skill:public-note', source: 'skill', description: 'Read the public note' },
      { name: 'latch-permission:other', source: 'extension' },
      { name: 'bad name', source: 'prompt' },
      { name: 'future', source: 'unknown' },
      { name: 'compact', source: 'extension', description: 'Must not replace the native operation' },
      ...Array.from({ length: 220 }, (_, i) => ({ name: `public-${i}`, source: 'prompt' })),
    ]
    const entries = [...openedWith(commands), ...commandReply('Hello')]
    const { bridge, root, status, settledDetail } = await piFixture(entries)
    const { sessionId } = await bridge.createTask({ prompt: 'Hello', requestId: 'first', cwd: root })
    const listed = (await settledDetail(sessionId)).commands!
    expect(listed).toHaveLength(226)
    expect(listed.slice(0, 6)).toEqual([
      expect.objectContaining({ name: 'compact', idleOnly: true }),
      expect.objectContaining({ name: 'name', idleOnly: true }),
      expect.objectContaining({ name: 'export', idleOnly: true }),
      { name: 'inspect', description: 'Inspect the public plan', idleOnly: true },
      { name: 'plan-note', description: 'Expand the plan' },
      { name: 'skill:public-note', description: 'Read the public note' },
    ])
    expect(listed.some(command => /latch-permission|bad name|future/u.test(command.name))).toBe(false)
    expect(JSON.stringify(listed)).not.toContain('private-resource')
    expect((await bridge.detail(sessionId)).skills).toEqual([{ name: 'public-note', invocation: '/skill:public-note' }])
    expect(readReplayStatus(status)).toMatchObject({ cursor: entries.length, total: entries.length })
  })

  it.each(['long-descriptions', 'unicode-names', 'count'] as const)(
    'preserves pi skill invocations within the public %s budget and keeps the last native skill callable',
    async kind => {
      const names = Array.from({ length: kind === 'count' ? 205 : 200 }, (_, index) =>
        kind === 'unicode-names' ? `${'界'.repeat(90)}${index}` : `public-${index}`,
      )
      const command = `/skill:${names.at(-1)!} keep the plan`
      const entries = [
        ...openedWith(
          names.map(name => ({
            name: `skill:${name}`,
            source: 'skill',
            description: '界'.repeat(1000),
            sourceInfo: { path: '/private/skills', scope: 'project' },
          })),
        ),
        ...commandReply(command),
        ...commandReply('PUBLIC BRIEF\n\nHello'),
      ]
      const { bridge, root, status, settledDetail } = await piFixture(entries)
      const brief = { segments: [{ source: 'user' as const, text: 'PUBLIC BRIEF' }] }
      const agentContext = { agent: { customAgentId: 'agt_commands' }, instructions: '', brief, revision: 'a'.repeat(64) }
      const { sessionId } = await bridge.createTask({ prompt: command, requestId: 'first', cwd: root, agentContext })
      const detail = await settledDetail(sessionId)
      expect(readSessionSkills(detail.skills)).toEqual(detail.skills)
      expect(detail.skills?.every(skill => skill.description === undefined && skill.scope === 'project')).toBe(true)
      expect(
        Buffer.byteLength(JSON.stringify({ skills: detail.skills, ...(detail.skillsTruncated ? { skillsTruncated: true } : {}) })),
      ).toBeLessThanOrEqual(MAX_SESSION_SKILLS_BYTES)
      if (kind === 'long-descriptions') {
        expect(detail.skills).toHaveLength(200)
        expect(detail.skills?.at(-1)?.invocation).toBe(`/skill:${names.at(-1)!}`)
        expect(detail.skillsTruncated).toBeUndefined()
      } else expect(detail.skillsTruncated).toBe(true)
      expect(JSON.stringify(detail.skills)).not.toContain('/private/skills')
      expect(detail.messages.find(message => message.role === 'user')?.agentBrief).toBeUndefined()
      await bridge.prompt(sessionId, 'Hello', 'next')
      const followUp = await settledDetail(sessionId)
      expect(followUp.messages.filter(message => message.role === 'user').at(-1)?.agentBrief).toEqual(brief)
      expect(readReplayStatus(status)).toMatchObject({ cursor: entries.length, total: entries.length })
    },
  )

  it.each([true, false])('keeps a first skill command literal only when the native catalog knows its complete name (%s)', async known => {
    const command = known ? '/skill:public-note keep the plan' : '/skill:public-notebook keep the plan'
    const entries = [
      ...openedWith([{ name: 'skill:public-note', source: 'skill' }]),
      ...commandReply(known ? command : `PUBLIC BRIEF\n\n${command}`),
      ...commandReply(known ? 'PUBLIC BRIEF\n\nHello' : 'Hello'),
    ]
    const { bridge, root, status, settledDetail } = await piFixture(entries)
    const brief = { segments: [{ source: 'user' as const, text: 'PUBLIC BRIEF' }] }
    const agentContext = { agent: { customAgentId: 'agt_commands' }, instructions: '', brief, revision: 'a'.repeat(64) }
    const { sessionId } = await bridge.createTask({ prompt: command, requestId: 'first', cwd: root, agentContext })
    expect((await settledDetail(sessionId)).messages.find(message => message.role === 'user')?.agentBrief).toEqual(
      known ? undefined : brief,
    )
    await bridge.prompt(sessionId, 'Hello', 'next')
    expect((await settledDetail(sessionId)).messages.filter(message => message.role === 'user').at(-1)?.agentBrief).toEqual(
      known ? brief : undefined,
    )
    expect(readReplayStatus(status)).toMatchObject({ cursor: entries.length, total: entries.length })
  })

  it('does not trust a command with the gate basename from another extension path', async () => {
    const entries = [
      ...opened.slice(0, 10),
      out('get_commands'),
      answer('get_commands', {
        commands: [{ name: 'latch-permission', source: 'extension', sourceInfo: { path: '/other/latch-permission.ts' } }],
      }),
    ]
    const path = await transcript('wrong-gate', [{ step: 'prompt', text: 'Do nothing' }, { step: 'settle' }], entries)
    const { detail, status } = await replayTranscript(path, cleanups)
    expect(status?.failure).toBeUndefined()
    expect(status?.cursor).toBe(status?.total)
    expect(detail.summary.status).toBe('failed')
    expect(
      detail.messages
        .filter(item => item.role === 'system')
        .map(item => item.text)
        .join(''),
    ).toContain('无法确认')
  })

  it.each(['/latch-permission never', ' /latch-permission:2 never', '/latch-permission:custom never'])(
    'refuses the internal permission command in user text: %s',
    async text => {
      const path = await transcript('user-gate-command', [{ step: 'prompt', text }, { step: 'settle' }], opened)
      const { detail, status } = await replayTranscript(path, cleanups)
      expect(status?.failure).toBeUndefined()
      expect(status?.cursor).toBe(status?.total)
      expect(detail.summary.status).toBe('failed')
      expect(detail.config?.find(option => option.category === 'mode')?.currentValue).toBe('ask')
    },
  )

  it('refuses a definition whose arguments set what the wire does, and shows the RPC arguments in a launch', async () => {
    const record = (args: string[]): AgentRecord => ({ id: 'pi', name: 'pi', presetId: 'pi', command: 'pi', args, env: {}, enabled: true })
    for (const args of [['--mode', 'json'], ['--mode=json'], ['-p'], ['--no-session'], ['--session', '/tmp/x.jsonl'], ['-c']])
      expect(() => createAcpAgentPlugin(record(args)), args.join(' ')).toThrow(/由 Latch 设置/u)
    expect(() => createAcpAgentPlugin(record(['--model', 'anthropic/claude-sonnet-4-5']))).not.toThrow()

    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const bin = join(root, 'bin')
    const marks = join(root, 'marks')
    await mkdir(marks)
    await fakePrograms(bin, marks)
    setCommandSearch(() => [bin])
    const driver = await activate(createAcpAgentPlugin(record([])), cleanups)
    const paths = { dataDir: join(root, 'data'), workspace: root, tmpRoot: join(root, 'tmp') }
    const bridge = await openBridge(driver, paths, cleanups)
    const preview = await bridge.launchPreview!({ cwd: root })
    expect(preview).toMatchObject({
      command: join(bin, 'pi'),
      args: ['-e', '<会话临时目录>/latch-permission.ts', '--mode', 'rpc'],
      approvals: 'prompts',
      verified: true,
    })
    expect(driver.description).toContain('pi 的 RPC 模式')
    // pi receives the session's folder only, whatever the project holds.
    expect(driver.projectFolders).toBeUndefined()
    // Describing the launch ran nothing: the fake pi leaves a mark when it runs.
    expect(await readdir(marks)).toEqual([])
  })

  it('refuses a pi too old to clear its queue, when a session starts and in a test start', async () => {
    // pi before 0.84.4 answers clear_queue as a command it does not know, and before 0.80.4 never settles a turn.
    const old: ReplayEntry[] = [
      out('get_state'),
      answer('get_state', STATE),
      out('clear_queue'),
      { type: 'emit_inbound', frame: { kind: 'response', method: 'clear_queue', error: 'Unknown command: clear_queue' } },
    ]
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const bin = join(root, 'bin')
    const marks = join(root, 'marks')
    await mkdir(marks)
    await fakePrograms(bin, marks)
    setCommandSearch(() => [bin])
    const record = (path: string, status: string): AgentRecord => ({
      id: 'pi',
      name: 'pi',
      presetId: 'pi',
      command: process.execPath,
      args: [REPLAY_AGENT],
      env: replayEnv({ transcript: path, status, workspace: root }),
      enabled: true,
    })
    const refusal = 'pi 的版本低于 0.84.4（它不认识 clear_queue），已拒绝启动。升级到 0.84.4 或更高版本后再试。'

    const started = join(root, 'started.json')
    const plugin = createAcpAgentPlugin(record(await transcript('old', [], old), started), {
      stopGraceMs: 300,
      requestTimeoutMs: 5_000,
      log: () => {},
    })
    const driver = await activate(plugin, cleanups)
    const bridge = await openBridge(driver, { dataDir: join(root, 'data'), workspace: root, tmpRoot: join(root, 'tmp') }, cleanups)
    const { sessionId } = await bridge.createTask({ prompt: 'hello', requestId: 'old-pi', cwd: root })
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 5_000 }).toBe('failed')
    const detail = await bridge.detail(sessionId)
    expect(detail.messages.filter(message => message.role === 'system').map(message => message.text)).toContain(refusal)
    // Nothing was sent past the check: no session, no prompt.
    expect(readReplayStatus(started)).toMatchObject({ cursor: old.length, total: old.length })

    const probed = join(root, 'probed.json')
    const agent = record(await transcript('old-probe', [], old), probed)
    const options = { dataDir: join(root, 'probe-data'), cwd: root }
    const preview = await agentProbePreview(agent, options)
    const result = await probeAgent(agent, { ...options, expectedLaunchHash: preview.launchHash })
    expect(result.status).toBe('failed')
    expect(result.diagnostic).toContain(refusal)
    expect(await readdir(marks)).toEqual([])
  })

  it('prefetches its lists once per definition in an empty private folder and sends no prompt', async () => {
    const path = await transcript('catalogue', [], opened)
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const bin = join(root, 'bin')
    const marks = join(root, 'marks')
    await mkdir(marks)
    await fakePrograms(bin, marks)
    setCommandSearch(() => [bin])
    const status = join(root, 'status.json')
    const record: AgentRecord = {
      id: 'pi',
      name: 'pi',
      presetId: 'pi',
      command: process.execPath,
      args: [REPLAY_AGENT],
      env: replayEnv({ transcript: path, status, workspace: root }),
      enabled: true,
    }
    const driver = await activate(createAcpAgentPlugin(record, { stopGraceMs: 300, requestTimeoutMs: 5_000, log: () => {} }), cleanups)
    const bridge = await openBridge(driver, { dataDir: join(root, 'data'), workspace: root, tmpRoot: join(root, 'tmp') }, cleanups)

    expect(bridge.catalogueRead!()).toMatchObject({ when: 'select' })
    expect(await bridge.readCatalogue!({ auto: true })).toEqual({ ran: true })
    expect(await bridge.readCatalogue!({ auto: true })).toEqual({ ran: false })
    const played = readReplayStatus(status)!
    expect(played.failure).toBeUndefined()
    expect(played.cursor).toBe(played.total)
    expect(played.starts).toHaveLength(1)
    expect(played.starts[0]!.argv).toEqual(['-e', expect.stringMatching(/\/latch-permission\.ts$/u), '--mode', 'rpc'])
    expect(played.starts[0]!.cwd.startsWith(join(root, 'tmp', 'catalogue-'))).toBe(true)
    const catalogue = bridge.catalogue!()
    expect(catalogue?.options.find(option => option.category === 'model')?.options.map(option => option.value)).toEqual([
      'anthropic/claude-sonnet-4-5',
    ])
    expect(catalogue?.options.find(option => option.category === 'thought_level')?.currentValue).toBe('medium')
    expect(await readdir(marks)).toEqual([])
  })

  it('says what a pi extension asked that Latch cannot answer, and tells pi it was cancelled', async () => {
    const path = await transcript(
      'dialog',
      [{ step: 'prompt', text: 'Pick one' }, { step: 'settle' }],
      [
        ...opened,
        out('prompt', { message: 'Pick one' }),
        answer('prompt', { disposition: 'started' }),
        event('agent_start'),
        {
          type: 'emit_inbound',
          frame: {
            kind: 'request',
            method: 'extension_ui_request',
            params: { method: 'select', title: 'Which branch?', options: ['main', 'dev'] },
          },
        },
        { type: 'expect_outbound', frame: { kind: 'response', method: 'extension_ui_request', result: { cancelled: true } } },
        event('message_start', { message: { role: 'assistant', content: [] } }),
        event('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'Staying on main.' }], stopReason: 'stop' } }),
        event('agent_end', { messages: [], willRetry: false }),
        event('agent_settled', { aborted: false }),
        ...stats,
      ],
    )
    // pi takes no MCP servers, so it gets no browser tools: the Host's tool gateway is never asked for a token.
    const asked: string[] = []
    const toolGateway = {
      open: ({ sessionId }: { sessionId: string }) => {
        asked.push(sessionId)
        throw new Error('pi takes no MCP servers')
      },
    }
    const { detail, status, marks } = await replayTranscript(path, cleanups, { toolGateway })
    expect(asked).toEqual([])
    expect(status?.failure).toBeUndefined()
    expect(status).toMatchObject({ cursor: status?.total })
    expect(marks).toEqual([])
    expect(detail.summary.status).toBe('idle')
    expect(detail.permission?.notes).toContain('pi 的其他扩展在 Latch 的询问之外运行，它们可以自己执行任何事')
    const notes = detail.messages.filter(message => message.role === 'system').map(message => message.text)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('pi 发来请求 elicitation/create')
    expect(notes[0]).toContain('Which branch?')
    // The reply came whole at its end, with no pieces before it.
    expect(detail.messages.filter(message => message.role === 'assistant').map(message => message.text)).toEqual(['Staying on main.'])
    expect(detail.usageReport?.cost).toEqual({ amount: 0.001, currency: 'USD' })
  })

  it('says which additions to the turn a stop withdrew before pi read them', async () => {
    const path = await transcript(
      'stop_after_steer',
      [
        { step: 'prompt', text: 'Build it' },
        { step: 'steer', text: 'Also lint', when: 'tool' },
        { step: 'cancel', when: 'tool' },
        { step: 'settle' },
      ],
      [
        ...opened,
        out('prompt', { message: 'Build it' }),
        answer('prompt', { disposition: 'started' }),
        event('agent_start'),
        event('tool_execution_start', { toolCallId: 'call-1', toolName: 'bash', args: { command: 'npm run build' } }),
        out('steer', { message: 'Also lint' }),
        answer('steer', { disposition: 'queued' }),
        out('clear_queue'),
        answer('clear_queue', { steering: ['Also lint'], followUp: [] }),
        out('abort'),
        event('tool_execution_end', {
          toolCallId: 'call-1',
          toolName: 'bash',
          result: { content: [{ type: 'text', text: 'Command aborted' }] },
          isError: true,
        }),
        event('agent_end', { messages: [], willRetry: false }),
        event('agent_settled', { aborted: true }),
        answer('abort'),
        ...stats,
      ],
    )
    const { detail, status } = await replayTranscript(path, cleanups)
    expect(status?.failure).toBeUndefined()
    expect(detail.summary.status).toBe('cancelled')
    expect(detail.messages.find(message => message.role === 'user' && message.steered)).toMatchObject({
      text: 'Also lint',
      steerDelivery: 'not-delivered',
    })
    const notes = detail.messages.filter(message => message.role === 'system').map(message => message.text)
    expect(notes).toContain('pi 提示：停止前追加的内容还没送到 pi，已撤回\nAlso lint')
  })

  it('sends the image bytes with the caption in a pi steer command', async () => {
    const image = {
      id: 'abcdefghijklmnopqrstuv',
      name: 'screen.png',
      kind: 'image',
      mime: 'image/png',
      size: 3,
      sha256: 'a'.repeat(64),
    } as const
    const content = { type: 'image', data: 'cG5n', mimeType: image.mime } as const
    const entries = [
      ...opened,
      out('prompt', { message: 'Start' }),
      answer('prompt', { disposition: 'started' }),
      event('agent_start'),
      event('tool_execution_start', { toolCallId: 'call-1', toolName: 'read', args: { path: 'a' } }),
      out('steer', { message: 'See screenshot', images: [content] }),
      answer('steer', { disposition: 'queued' }),
      event('agent_end', { messages: [], willRetry: false }),
      event('agent_settled', { aborted: false }),
      ...stats,
    ]
    const { bridge, root, status, settledDetail } = await piFixture(entries, { readAttachment: async () => content })
    const { sessionId } = await bridge.createTask({ prompt: 'Start', requestId: 'first', cwd: root })
    await expect
      .poll(async () => (await bridge.detail(sessionId)).messages.some(message => message.role === 'tool'), { timeout: 8_000 })
      .toBe(true)
    expect((await bridge.detail(sessionId)).steerAttachments).toBe(true)
    expect(await bridge.steerWithAttachments!(sessionId, 'See screenshot', 'added', [image])).toBe('injected')
    expect((await settledDetail(sessionId)).messages.filter(message => message.steered)).toMatchObject([
      { text: 'See screenshot', attachments: [image], steerDelivery: 'unknown' },
    ])
    expect(readReplayStatus(status)).toMatchObject({ cursor: entries.length, total: entries.length })
  })

  it("fails the turn with pi's own words when the model service refused it, keys left out", async () => {
    const path = await transcript(
      'provider_failure',
      [{ step: 'prompt', text: 'Say hello' }, { step: 'settle' }],
      [
        ...opened,
        out('prompt', { message: 'Say hello' }),
        answer('prompt', { disposition: 'started' }),
        event('agent_start'),
        event('message_start', { message: { role: 'assistant', content: [] } }),
        event('message_end', {
          message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '529 overloaded_error: Overloaded' },
        }),
        event('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: `401 invalid x-api-key ${KEY}` }),
        event('agent_end', { messages: [], willRetry: false }),
        event('agent_settled', { aborted: false }),
        ...stats,
      ],
    )
    const { detail, status } = await replayTranscript(path, cleanups)
    expect(status?.failure).toBeUndefined()
    expect(detail.summary.status).toBe('failed')
    const notes = detail.messages.filter(message => message.role === 'system').map(message => message.text)
    expect(notes.at(-1)).toBe('pi 返回错误：529 overloaded_error: Overloaded')
    // A service's error that echoes a key reaches the session without it.
    expect(notes[0]).toContain('pi 警告：401 invalid x-api-key')
    expect(notes.join('\n')).not.toContain(KEY)
  })

  it('starts a new pi session in the same process for a new context, on the same model and thinking', async () => {
    const turn = (text: string, reply: string, sessionFile = FILE): ReplayEntry[] => [
      out('prompt', { message: text }),
      answer('prompt', { disposition: 'started' }),
      event('agent_start'),
      event('message_start', { message: { role: 'assistant', content: [] } }),
      event('message_update', { assistantMessageEvent: { type: 'text_delta', delta: reply } }),
      event('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: reply }], stopReason: 'stop' } }),
      event('agent_end', { messages: [], willRetry: false }),
      event('agent_settled', { aborted: false }),
      ...readIn({ ...STATE, sessionFile }),
    ]
    const next = FILE.replace('_1.jsonl', '_2.jsonl')
    const path = await transcript(
      'fresh_context',
      [{ step: 'prompt', text: 'First' }, { step: 'settle' }, { step: 'prompt', text: 'Again', fresh: true }, { step: 'settle' }],
      [
        ...opened,
        ...turn('First', 'one'),
        out('new_session'),
        answer('new_session', { cancelled: false }),
        out('get_state'),
        answer('get_state', { ...STATE, sessionFile: next, sessionId: '2' }),
        out('get_available_models'),
        answer('get_available_models', { models: [MODEL] }),
        out('get_available_thinking_levels'),
        answer('get_available_thinking_levels', { levels: ['off', 'low', 'medium', 'high'] }),
        ...gateRead('ask'),
        ...turn('Again', 'two', next),
      ],
    )
    const { detail, status } = await replayTranscript(path, cleanups)
    expect(status?.failure).toBeUndefined()
    expect(status?.starts).toHaveLength(1)
    expect(detail.messages.filter(message => message.role === 'user').map(message => [message.text, message.freshContext])).toEqual([
      ['First', undefined],
      ['Again', true],
    ])
    expect(detail.messages.filter(message => message.role === 'assistant').map(message => message.thinking)).toEqual(['中', '中'])
  })

  it("stops a /compact with pi's abort, and leaves one added to a running turn for a turn of its own", async () => {
    const first = (text: string, reply: string): ReplayEntry[] => [
      out('prompt', { message: text }),
      answer('prompt', { disposition: 'started' }),
      event('agent_start'),
      event('message_start', { message: { role: 'assistant', content: [] } }),
      event('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: reply }], stopReason: 'stop' } }),
      event('agent_end', { messages: [], willRetry: false }),
      event('agent_settled', { aborted: false }),
      ...stats,
    ]
    const entries: ReplayEntry[] = [
      ...opened,
      ...first('Say hello', 'Hello.'),
      out('compact', { customInstructions: 'Keep the plan' }),
      event('compaction_start', { reason: 'manual' }),
      out('clear_queue'),
      answer('clear_queue', { steering: [], followUp: [] }),
      out('abort'),
      event('compaction_end', { reason: 'manual', aborted: true, willRetry: false }),
      { type: 'emit_inbound', frame: { kind: 'response', method: 'compact', error: 'Compaction cancelled' } },
      answer('abort'),
      ...stats,
    ]
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const bin = join(root, 'bin')
    const marks = join(root, 'marks')
    await mkdir(marks)
    await fakePrograms(bin, marks)
    setCommandSearch(() => [bin])
    const status = join(root, 'status.json')
    const record: AgentRecord = {
      id: 'pi',
      name: 'pi',
      presetId: 'pi',
      command: process.execPath,
      args: [REPLAY_AGENT],
      env: replayEnv({ transcript: await transcript('compact_stop', [], entries), status, workspace: root }),
      enabled: true,
    }
    const driver = await activate(createAcpAgentPlugin(record, { stopGraceMs: 300, requestTimeoutMs: 5_000, log: () => {} }), cleanups)
    const bridge = await openBridge(driver, { dataDir: join(root, 'data'), workspace: root, tmpRoot: join(root, 'tmp') }, cleanups)
    const { sessionId } = await bridge.createTask({ prompt: 'Say hello', requestId: 'first', cwd: root })
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 5_000 }).toBe('idle')
    expect((await bridge.detail(sessionId)).commands).toContainEqual(expect.objectContaining({ name: 'compact', idleOnly: true }))

    await bridge.prompt(sessionId, '/compact  Keep the plan ', 'compact')
    const rows = async () => (await bridge.detail(sessionId)).messages.map(message => `${message.role}:${message.text}`)
    await expect.poll(rows, { timeout: 5_000 }).toContain('system:pi 正在压缩上下文…')
    expect(await bridge.steer!(sessionId, '/compact', 'added')).toBe('prompt-required')
    await bridge.cancel(sessionId)
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 5_000 }).toBe('cancelled')
    expect((await rows()).slice(2)).toEqual(['user:/compact  Keep the plan ', 'system:pi 已取消压缩上下文'])
    expect(readReplayStatus(status)).toMatchObject({ cursor: entries.length, total: entries.length })
    expect(await readdir(marks)).toEqual([])
  })

  it('says which try of a summary or a reply pi is at, and nothing more once the tries are over', async () => {
    const overloaded = `503 overloaded ${KEY}`
    const scheduled = (attempt: number, errorMessage: unknown) =>
      event('summarization_retry_scheduled', { attempt, maxAttempts: 3, delayMs: 200, errorMessage })
    const trying = event('summarization_retry_attempt_start', { source: 'compaction', reason: 'threshold' })
    const path = await transcript(
      'retries_end',
      [{ step: 'prompt', text: 'Say hello' }, { step: 'settle' }],
      [
        ...opened,
        out('prompt', { message: 'Say hello' }),
        answer('prompt', { disposition: 'started' }),
        event('agent_start'),
        event('compaction_start', { reason: 'threshold' }),
        scheduled(1, overloaded),
        trying,
        scheduled(2, 'terminated'),
        trying,
        event('summarization_retry_finished'),
        event('compaction_end', { reason: 'threshold', result: { summary: 'Short.' }, aborted: false, willRetry: false }),
        ...[undefined, '', 7, { message: 'x' }].map(errorMessage => scheduled(1, errorMessage)),
        event('message_start', { message: { role: 'assistant', content: [] } }),
        event('message_end', { message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'busy' } }),
        event('agent_end', { messages: [], willRetry: true }),
        event('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 200, errorMessage: 'busy' }),
        event('agent_start'),
        event('message_start', { message: { role: 'assistant', content: [] } }),
        event('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'Hello.' }], stopReason: 'stop' } }),
        event('auto_retry_end', { success: true, attempt: 1 }),
        event('agent_end', { messages: [], willRetry: false }),
        event('agent_settled', { aborted: false }),
        ...stats,
      ],
    )
    const { detail, status } = await replayTranscript(path, cleanups)
    expect(status?.failure).toBeUndefined()
    expect(detail.summary.status).toBe('idle')
    const rows = detail.messages.filter(message => message.role !== 'user').map(message => message.text)
    expect(rows).toEqual([
      'pi 已压缩上下文\nShort.',
      expect.stringMatching(/^pi 警告：503 overloaded .*\n第 1 次重试，最多 3 次$/u),
      'pi 警告：terminated\n第 2 次重试，最多 3 次',
      'pi 警告：busy\n第 1 次重试，最多 3 次',
      'Hello.',
    ])
    expect(rows.join('\n')).not.toContain(KEY)
  })

  it("says a compaction failed with the model service's words, keys left out", async () => {
    const path = await transcript(
      'compaction_failure',
      [{ step: 'prompt', text: 'Say hello' }, { step: 'settle' }],
      [
        ...opened,
        out('prompt', { message: 'Say hello' }),
        answer('prompt', { disposition: 'started' }),
        event('agent_start'),
        event('message_start', { message: { role: 'assistant', content: [] } }),
        event('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'Hello.' }], stopReason: 'stop' } }),
        event('agent_end', { messages: [], willRetry: false }),
        event('compaction_start', { reason: 'threshold' }),
        event('compaction_end', {
          reason: 'threshold',
          aborted: false,
          willRetry: false,
          errorMessage: `Compaction failed: 401 Incorrect API key provided: ${KEY}`,
        }),
        event('agent_settled', { aborted: false }),
        ...stats,
      ],
    )
    const { detail, status } = await replayTranscript(path, cleanups)
    expect(status?.failure).toBeUndefined()
    expect(detail.summary.status).toBe('idle')
    const notes = detail.messages.filter(message => message.role === 'system').map(message => message.text)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('pi 压缩上下文失败：401 Incorrect API key provided:')
    expect(JSON.stringify(detail)).not.toContain(KEY)
  })

  it('keeps separate compaction boundaries after resuming the same pi session and when a start is missing', async () => {
    const compactedReply = (text: string, used: number, start: boolean): ReplayEntry[] => [
      out('prompt', { message: text }),
      answer('prompt', { disposition: 'started' }),
      event('agent_start'),
      ...(start ? [event('compaction_start', { reason: 'threshold' })] : []),
      event('compaction_end', { reason: 'threshold', aborted: false, willRetry: false }),
      event('agent_end', { messages: [], willRetry: false }),
      event('agent_settled', { aborted: false }),
      out('get_state'),
      answer('get_state', STATE),
      out('get_session_stats'),
      answer('get_session_stats', { contextUsage: { tokens: used, contextWindow: 200_000 } }),
    ]
    const path = await transcript(
      'repeat_compaction_after_resume',
      [
        { step: 'prompt', text: 'First' },
        { step: 'settle' },
        { step: 'reopen' },
        { step: 'prompt', text: 'Second' },
        { step: 'settle' },
        { step: 'prompt', text: 'Third' },
        { step: 'settle' },
      ],
      [
        ...opened,
        ...compactedReply('First', 30, true),
        { type: 'runtime_exit' },
        ...opened.slice(0, 4),
        out('switch_session', { sessionPath: FILE }),
        answer('switch_session', { cancelled: false }),
        ...opened.slice(4),
        ...compactedReply('Second', 20, true),
        ...compactedReply('Third', 10, false),
      ],
    )
    const { detail, status } = await replayTranscript(path, cleanups)
    expect(status?.failure).toBeUndefined()
    expect(status?.starts).toHaveLength(2)
    const users = detail.messages.filter(message => message.role === 'user')
    expect(detail.contextEvents).toMatchObject(users.map(user => ({ turnId: user.id, status: 'completed', source: 'acp' })))
    expect(new Set(detail.contextEvents?.map(event => event.id)).size).toBe(3)
    expect(users.map(user => user.turn?.contextWindow)).toMatchObject([
      { used: 30, epoch: 1 },
      { used: 20, epoch: 2 },
      { used: 10, epoch: 3 },
    ])
  })

  describe("a fork of a pi session, in pi's own record", () => {
    const T0 = Date.parse('2026-01-01T00:00:00.000Z')
    const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
    const message = (id: string, parentId: string | null, seconds: number, role: string, text: string) => ({
      type: 'message',
      id,
      parentId,
      timestamp: at(seconds),
      message: { role, content: role === 'user' ? text : [{ type: 'text', text }] },
    })
    /** pi's record of the source: two turns, the second begun a minute after the first. */
    const RECORD = [
      message('u1', null, 0.5, 'user', 'First'),
      message('a1', 'u1', 1, 'assistant', 'one'),
      message('u2', 'a1', 60.5, 'user', 'Second'),
      message('a2', 'u2', 61, 'assistant', 'two'),
    ]
    const SEED = '以下是会话「First」到第 1 轮为止的记录\n<会话记录>…</会话记录>\n\n'
    const START = FILE.replace('_1.jsonl', '_start.jsonl')
    const FORKED = FILE.replace('_1.jsonl', '_fork.jsonl')
    const turn = (text: string, reply: string): ReplayEntry[] => [
      out('prompt', { message: text }),
      answer('prompt', { disposition: 'started' }),
      event('agent_start'),
      event('message_start', { message: { role: 'assistant', content: [] } }),
      event('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: reply }], stopReason: 'stop' } }),
      event('agent_end', { messages: [], willRetry: false }),
      event('agent_settled', { aborted: false }),
      ...stats,
    ]
    const lists: ReplayEntry[] = [
      out('get_available_models'),
      answer('get_available_models', { models: [MODEL] }),
      out('get_available_thinking_levels'),
      answer('get_available_thinking_levels', { levels: ['off', 'low', 'medium', 'high'] }),
      ...gateRead('ask'),
    ]
    /** The forking process: started, then what it does to open the fork, then the fork's first turn. */
    const forking = (fork: ReplayEntry[], sent: string): ReplayEntry[] => [
      out('get_state'),
      answer('get_state', { ...STATE, sessionFile: START }),
      out('clear_queue'),
      answer('clear_queue', { steering: [], followUp: [] }),
      ...fork,
      ...turn(sent, 'three'),
    ]
    const switched: ReplayEntry[] = [
      out('switch_session', { sessionPath: FILE }),
      answer('switch_session', { cancelled: false }),
      out('get_entries'),
      answer('get_entries', { entries: RECORD, leafId: 'a2' }),
    ]
    /** After pi could not: off the source onto a new session of its own, which the fork then opens. */
    const left: ReplayEntry[] = [
      out('new_session'),
      answer('new_session', { cancelled: false }),
      out('get_state'),
      answer('get_state', { ...STATE, sessionFile: START }),
      ...lists,
    ]

    /**
     * A pi session of two turns on a clock the test moves, closed, then forked after its first turn by a new process. With
     * `next`, the fork's first turn is stopped before pi opens a session, and `next` is sent as its second.
     */
    async function forkFirstTurn(fork: ReplayEntry[], sent: string, next?: string) {
      const entries: ReplayEntry[] = [
        ...opened,
        ...turn('First', 'one'),
        ...turn('Second', 'two'),
        { type: 'runtime_exit' },
        ...forking(fork, sent),
      ]
      const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-')))
      cleanups.push(() => rm(root, { recursive: true, force: true }))
      const bin = join(root, 'bin')
      const marks = join(root, 'marks')
      await mkdir(marks)
      await fakePrograms(bin, marks)
      setCommandSearch(() => [bin])
      const status = join(root, 'status.json')
      const record: AgentRecord = {
        id: 'pi',
        name: 'pi',
        presetId: 'pi',
        command: process.execPath,
        args: [REPLAY_AGENT],
        env: replayEnv({ transcript: await transcript('fork', [], entries), status, workspace: root }),
        enabled: true,
      }
      const driver = await activate(createAcpAgentPlugin(record, { stopGraceMs: 300, requestTimeoutMs: 5_000, log: () => {} }), cleanups)
      let now = T0
      const open = async () => {
        const bridge = driver.create({
          dataDir: join(root, 'data'),
          workspaceRoot: root,
          tmpRoot: join(root, 'tmp'),
          providerId: 'unused',
          registry: {
            acquire() {
              throw new Error('ACP sessions do not lease Host providers')
            },
          },
          securityEvent: () => {},
          clock: () => now,
        })
        cleanups.push(() => bridge.close())
        await bridge.start()
        return bridge
      }
      const launch = async (bridge: Awaited<ReturnType<typeof open>>) => (await bridge.launchPreview!({ cwd: root })).launchHash
      const settled = async (bridge: Awaited<ReturnType<typeof open>>, sessionId: string) =>
        expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 5_000 }).toBe('idle')

      const first = await open()
      const { sessionId: source } = await first.createTask({
        prompt: 'First',
        requestId: 'first',
        cwd: root,
        expectedLaunchHash: await launch(first),
      })
      await settled(first, source)
      now = T0 + 60_000
      await first.prompt(source, 'Second', 'second')
      await settled(first, source)
      const upTo = (await first.detail(source)).messages.find(item => item.role === 'assistant')!.id
      await first.close()

      now = T0 + 120_000
      const second = await open()
      const { sessionId } = await second.createTask({
        prompt: `${SEED}Branch`,
        requestId: 'fork',
        cwd: root,
        fork: { taskId: source, upToMessageId: upTo, prefixLength: SEED.length },
        expectedLaunchHash: await launch(second),
      })
      if (next !== undefined) {
        expect(await second.cancel(sessionId)).toBe(true)
        expect((await second.detail(sessionId)).summary.status).toBe('cancelled')
        await second.prompt(sessionId, next, 'next')
      }
      await settled(second, sessionId)
      expect(readReplayStatus(status)).toMatchObject({ cursor: entries.length, total: entries.length })
      expect(await readdir(marks)).toEqual([])
      return (await second.detail(sessionId)).messages
    }

    it("forks before the first user message of the next turn, and sends the person's words alone", async () => {
      const messages = await forkFirstTurn(
        [
          ...switched,
          out('fork', { entryId: 'u2' }),
          answer('fork', { text: 'Second', cancelled: false }),
          out('get_state'),
          answer('get_state', { ...STATE, sessionFile: FORKED }),
          out('get_entries', { since: 'a1' }),
          answer('get_entries', { entries: [], leafId: 'a1' }),
          out('get_state'),
          answer('get_state', { ...STATE, sessionFile: FORKED }),
          ...lists,
        ],
        'Branch',
      )
      const first = messages.find(item => item.role === 'user')!
      expect(first).toMatchObject({ text: `${SEED}Branch`, nativeFork: true })
      expect(messages.filter(item => item.role === 'system')).toEqual([])
    })

    it('sends the text record when a pi extension cancels the fork, after leaving the source', async () => {
      const messages = await forkFirstTurn(
        [...switched, out('fork', { entryId: 'u2' }), answer('fork', { cancelled: true }), ...left],
        `${SEED}Branch`,
      )
      expect(messages.find(item => item.role === 'user')?.nativeFork).toBeUndefined()
      expect(messages.filter(item => item.role === 'system').map(item => item.text)).toEqual([
        'pi 没有用它自己的记录分叉：它的扩展取消了分叉。这次以文字带上来源会话到这一轮为止的记录。',
      ])
    })

    it('opens a session of its own when the first turn stopped before pi opened one, and says nothing of a fork', async () => {
      // Only the first turn carries the text record; a later one sent with pi's own fork, or with a note that the record
      // came along, would not be what pi got.
      const messages = await forkFirstTurn(
        [out('get_state'), answer('get_state', { ...STATE, sessionFile: START }), ...lists],
        'Next',
        'Next',
      )
      expect(messages.filter(item => item.role === 'user').map(item => [item.text, item.nativeFork])).toEqual([
        [`${SEED}Branch`, undefined],
        ['Next', undefined],
      ])
      expect(messages.filter(item => item.role === 'system')).toEqual([])
    })

    it("sends the text record when the source's session file is gone", async () => {
      // pi opens a file that is not there as an empty session rather than refusing.
      const messages = await forkFirstTurn(
        [
          out('switch_session', { sessionPath: FILE }),
          answer('switch_session', { cancelled: false }),
          out('get_entries'),
          answer('get_entries', { entries: [], leafId: null }),
          ...left,
        ],
        `${SEED}Branch`,
      )
      expect(messages.filter(item => item.role === 'system').map(item => item.text)).toEqual([
        'pi 没有用它自己的记录分叉：找不到来源会话在这一轮之前的记录。这次以文字带上来源会话到这一轮为止的记录。',
      ])
    })

    it('sends the text record when the copy pi made does not end at the turn', async () => {
      const messages = await forkFirstTurn(
        [
          ...switched,
          out('fork', { entryId: 'u2' }),
          answer('fork', { text: 'Second', cancelled: false }),
          out('get_state'),
          answer('get_state', { ...STATE, sessionFile: FORKED }),
          out('get_entries', { since: 'a1' }),
          answer('get_entries', { entries: [RECORD[2]], leafId: 'u2' }),
          ...left,
        ],
        `${SEED}Branch`,
      )
      expect(messages.filter(item => item.role === 'system').map(item => item.text)).toEqual([
        'pi 没有用它自己的记录分叉：分叉出的记录没有停在这一轮。这次以文字带上来源会话到这一轮为止的记录。',
      ])
    })

    it('plans the fork on the branch pi is on, by the time the next turn began', () => {
      const before = at(60)
      expect(forkPlan({ entries: RECORD, leafId: 'a2' }, before)).toEqual({ command: { type: 'fork', entryId: 'u2' }, keep: 'a1' })
      // The latest turn: the whole branch, settings written since then included.
      const setting = { type: 'model_change', id: 'm1', parentId: 'a2', timestamp: at(90), provider: 'openai', modelId: 'gpt-5.5' }
      expect(forkPlan({ entries: [...RECORD, setting], leafId: 'm1' }, at(120))).toEqual({ command: { type: 'clone' }, keep: 'm1' })
      // An abandoned branch is not what the model saw.
      const abandoned = message('x2', 'a1', 30, 'user', 'Abandoned')
      expect(forkPlan({ entries: [...RECORD, abandoned], leafId: 'a2' }, before)).toEqual({
        command: { type: 'fork', entryId: 'u2' },
        keep: 'a1',
      })
      // A /compact begun after the turn wrote no user message, and its summary must not come along.
      const compaction = { type: 'compaction', id: 'c1', parentId: 'a1', timestamp: at(62), summary: 'Summary', firstKeptEntryId: 'a1' }
      const after = { ...RECORD[2], parentId: 'c1', timestamp: at(120.5) }
      expect(forkPlan({ entries: [RECORD[0], RECORD[1], compaction, after], leafId: 'u2' }, before)).toBe(
        '它的记录在这一轮之后还有别的内容，例如压缩',
      )
      expect(forkPlan({ entries: [], leafId: null }, before)).toBe('找不到来源会话在这一轮之前的记录')
      expect(forkPlan({ entries: [{ ...RECORD[0], timestamp: 'later' }], leafId: 'u1' }, before)).toBe('它的会话记录缺少时间')
      expect(forkPlan({ entries: [RECORD[1]], leafId: 'a1' }, before)).toBe('它的会话记录不完整')
      expect(forkPlan({ entries: RECORD, leafId: 'a2' }, 'soon')).toBe('它的会话记录读不懂')
      // pi 1.x may insert a role:'system' message on a model switch right before the next user message.
      const switchModel = { type: 'model_change', id: 'm2', parentId: 'a1', timestamp: at(60.1), provider: 'openai', modelId: 'gpt-5.5' }
      const systemNote = message('s1', 'm2', 60.2, 'system', 'System prompt updated')
      const nextUser = { ...RECORD[2], parentId: 's1' }
      const nextReply = { ...RECORD[3], parentId: 'u2' }
      expect(forkPlan({ entries: [RECORD[0], RECORD[1], switchModel, systemNote, nextUser, nextReply], leafId: 'a2' }, before)).toEqual({
        command: { type: 'fork', entryId: 'u2' },
        keep: 's1',
      })
      // A compaction before the system message still blocks native fork.
      const sysAfterCompact = message('s2', 'c1', 63, 'system', 'System prompt updated')
      const userAfterCompact = { ...RECORD[2], parentId: 's2', timestamp: at(120.5) }
      expect(forkPlan({ entries: [RECORD[0], RECORD[1], compaction, sysAfterCompact, userAfterCompact], leafId: 'u2' }, before)).toBe(
        '它的记录在这一轮之后还有别的内容，例如压缩',
      )
    })
  })
})

const permissionLevel = (currentValue: string) => ({
  configOptions: expect.arrayContaining([expect.objectContaining({ id: 'mode', currentValue })]),
})

describe('pi RPC edge cases and hardening', () => {
  /** Spawns `PiWire` against an inline mock pi RPC script in an isolated temporary workspace. */
  async function mockPiWire(
    script: string,
    options: {
      routed?: boolean
      cliStore?: { home: string }
      onRequest?: (method: string, params: unknown) => Promise<unknown>
      onNotification?: (method: string, params: unknown) => void
    } = {},
  ) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-mock-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const scriptPath = join(root, 'mock-pi.mjs')
    const tmp = join(root, 'tmp')
    await mkdir(tmp, { mode: 0o700 })
    await writeFile(scriptPath, script)
    const notifications: Array<{ method: string; params: unknown }> = []
    const wire = PiWire.spawn(
      {
        command: process.execPath,
        args: [scriptPath],
        cwd: root,
        env: { PATH: process.env.PATH ?? '', TMPDIR: tmp },
        maxLineBytes: 8 * 1024 * 1024,
        redact: value => value,
      },
      {
        request: async (method, params) => (options.onRequest ? options.onRequest(method, params) : {}),
        notification: (method, params) => {
          notifications.push({ method, params })
          options.onNotification?.(method, params)
        },
        exit: () => {},
      },
      options.routed ?? false,
      options.cliStore,
    )
    cleanups.push(async () => {
      if (!wire.closed) await wire.stop('kill', 1_000)
    })
    return { root, wire, notifications }
  }

  /** Boilerplate RPC loop for inline mock scripts; `body` defines `function handle(cmd)` and optional `sessionFile`. */
  const mockHarness = (body: string) => `
import { basename } from 'node:path';
const argv = process.argv.slice(2);
const gatePath = argv.flatMap((a, i) => (a === '-e' && basename(argv[i + 1] ?? '') === 'latch-permission.ts' ? [argv[i + 1]] : []))[0];
const MODEL = { id: 'm1', name: 'M1', provider: 'anthropic', reasoning: true, contextWindow: 200000 };
let sessionFile = ${JSON.stringify(FILE)};
const send = r => process.stdout.write(JSON.stringify(r) + '\\n');
const ok = (command, id, data) => send({ id, type: 'response', command, success: true, ...(data === undefined ? {} : { data }) });
const fail = (command, id, error) => send({ id, type: 'response', command, success: false, error });
const received = [];
function defaultHandle(cmd) {
  const { id, type } = cmd;
  if (type === 'get_state') return ok(type, id, { model: MODEL, thinkingLevel: 'medium', isStreaming: false, isCompacting: false, sessionFile, sessionId: '1', messageCount: 0 });
  if (type === 'clear_queue') return ok(type, id, { steering: [], followUp: [] });
  if (type === 'get_available_models') return ok(type, id, { models: [MODEL] });
  if (type === 'get_available_thinking_levels') return ok(type, id, { levels: ['off', 'medium'] });
  if (type === 'get_commands') return ok(type, id, { commands: gatePath ? [{ name: 'latch-permission', source: 'extension', sourceInfo: { path: gatePath, source: 'cli', scope: 'temporary', origin: 'top-level' } }] : [] });
  if (type === 'prompt' && String(cmd.message ?? '').startsWith('/latch-permission')) {
    send({ type: 'extension_ui_request', id: 'st-1', method: 'setStatus', statusKey: 'latch-permission', statusText: 'ask' });
    return ok(type, id, { disposition: 'handled' });
  }
  if (type === 'get_session_stats') return ok(type, id, { tokens: { input: 10, output: 5 }, cost: 0.001, contextUsage: { tokens: 15, contextWindow: 200000 } });
  if (type === 'new_session') return ok(type, id, { cancelled: false });
  return ok(type, id);
}
${body}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  for (let i = buf.indexOf('\\n'); i !== -1; i = buf.indexOf('\\n')) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const cmd = JSON.parse(line);
    received.push(cmd);
    if (handle(cmd) === false) defaultHandle(cmd);
  }
});
`

  it('keeps the beginning and the end of a long output', async () => {
    const shown: string[] = []
    const { wire } = await mockPiWire(
      mockHarness(`
function handle({ type, id, message }) {
  if (type !== 'prompt' || message.startsWith('/latch-permission')) return false;
  ok(type, id, { disposition: 'started' });
  send({ type: 'agent_start' });
  send({ type: 'tool_execution_start', toolCallId: 'long', toolName: 'bash', args: { command: 'make' } });
  const result = { content: [{ type: 'text', text: 'begin' + 'x'.repeat(100 * 1024) + 'end' }] };
  send({ type: 'tool_execution_update', toolCallId: 'long', toolName: 'bash', partialResult: result });
  send({ type: 'tool_execution_end', toolCallId: 'long', toolName: 'bash', isError: false, result });
  send({ type: 'agent_end', messages: [], willRetry: false });
  send({ type: 'agent_settled', aborted: false });
  return true;
}
`),
      {
        onNotification: (_method, params) => {
          const { content } = (params as { update: { content?: Array<{ content?: { text?: string } }> } }).update
          if (Array.isArray(content) && content[0]?.content?.text) shown.push(content[0].content.text)
        },
      },
    )
    await wire.request('initialize', { protocolVersion: 1 }, 5000)
    const { sessionId } = (await wire.request('session/new', { cwd: '.', mcpServers: [] }, 5000)) as { sessionId: string }
    await wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    expect(shown).toHaveLength(2)
    for (const text of shown) expect(text).toMatch(/^beginx+\n…（中间省略 \d+ 个字符）…\nx+end$/u)
  })

  it('requires a fresh gate report even if it comes after the handled command, and never reuses an old level', async () => {
    const { wire } = await mockPiWire(
      mockHarness(`
function handle({ type, id, message }) {
  if (type !== 'prompt' || !message.startsWith('/latch-permission')) return false;
  ok(type, id, { disposition: 'handled' });
  if (message.endsWith('rule')) return true;
  setTimeout(() => send({ type: 'extension_ui_request', id: 'st-' + id, method: 'setStatus', statusKey: 'latch-permission',
    statusText: message.split(' ')[1] || 'ask' }), 40);
  return true;
}
`),
    )
    await wire.request('initialize', { protocolVersion: 1 }, 5000)
    const session = await wire.request('session/new', { cwd: '.', mcpServers: [] }, 5000)
    if (!session || typeof session !== 'object' || !('sessionId' in session)) throw new Error('missing session')
    expect(session).toMatchObject(permissionLevel('ask'))
    const set = (value: string, ms = 1000) =>
      wire.request('session/set_config_option', { sessionId: session.sessionId, configId: 'mode', value }, ms)
    await expect(set('ask')).resolves.toMatchObject(permissionLevel('ask'))
    await expect(set('plan')).resolves.toMatchObject(permissionLevel('plan'))
    await expect(set('rule', 100)).rejects.toBeInstanceOf(RequestTimeout)
  })

  it('keeps a gateway failure when abort_retry makes pi settle as aborted', async () => {
    const { wire } = await mockPiWire(
      mockHarness(`
function handle({ type, id, message }) {
  if (type === 'prompt' && !message.startsWith('/latch-permission')) {
    ok(type, id, { disposition: 'started' });
    send({ type: 'agent_start' });
    send({ type: 'auto_retry_start', errorMessage: 'Gateway rejected the model' });
    return true;
  }
  if (type === 'abort_retry') {
    ok(type, id);
    send({ type: 'agent_end', messages: [], willRetry: false });
    send({ type: 'agent_settled', aborted: true });
    return true;
  }
  return false;
}
`).replace("provider: 'anthropic'", "provider: 'latch-gateway'"),
      { routed: true },
    )
    await wire.request('initialize', { protocolVersion: 1 }, 5000)
    const session = await wire.request('session/new', { cwd: '.', mcpServers: [] }, 5000)
    if (!session || typeof session !== 'object' || !('sessionId' in session)) throw new Error('missing session')
    const sessionId = session.sessionId
    await expect(wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] })).rejects.toMatchObject({
      message: 'Gateway rejected the model',
      data: { usage: { inputTokens: 10, outputTokens: 5 } },
    })
  })

  it('leaves the retry of a summary to pi, through the gateway too, and keeps quiet about one in a run it did not take', async () => {
    const { wire, notifications } = await mockPiWire(
      mockHarness(`
const retry = errorMessage => send({ type: 'summarization_retry_scheduled', attempt: 1, maxAttempts: 3, delayMs: 1, errorMessage });
function handle({ type, id, message }) {
  if (type === 'prompt' && !message.startsWith('/latch-permission')) {
    ok(type, id, { disposition: 'started' });
    send({ type: 'agent_start' });
    retry('in the turn');
    send({ type: 'agent_end', messages: [], willRetry: false });
    send({ type: 'agent_settled', aborted: false });
    setTimeout(() => { send({ type: 'agent_start' }); retry('in its own run'); }, 100);
    return true;
  }
  if (type === 'abort_retry') send({ type: 'extension_error', error: 'abort_retry was sent' });
  if (type === 'abort') {
    retry('while it stops');
    send({ type: 'agent_settled', aborted: true });
    ok(type, id);
    send({ type: 'extension_error', error: 'stopped' });
    return true;
  }
  return false;
}
`).replace("provider: 'anthropic'", "provider: 'latch-gateway'"),
      { routed: true },
    )
    await wire.request('initialize', { protocolVersion: 1 }, 5000)
    const session = (await wire.request('session/new', { cwd: '.', mcpServers: [] }, 5000)) as { sessionId: string }
    await wire.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'first' }] })
    const notices = () =>
      notifications.flatMap(({ params }) => {
        const { update } = params as { update?: { sessionUpdate: string; title?: string } }
        return update?.sessionUpdate === 'notice' ? [update.title] : []
      })
    await expect.poll(notices, { timeout: 5_000 }).toContain('stopped')
    expect(notices()).toEqual(['in the turn', 'stopped'])
  })

  it('clears stranded steering text on mid-turn steer race and returns promptRequired or unknown honestly', async () => {
    const { wire } = await mockPiWire(
      mockHarness(`
let steeringQueue = [];
let turnNum = 0;
function handle(cmd) {
  const { id, type } = cmd;
  if (type === 'prompt' && !String(cmd.message ?? '').startsWith('/latch-permission')) {
    turnNum++;
    ok(type, id, { disposition: 'started' });
    send({ type: 'agent_start' });
    send({ type: 'message_start', message: { role: 'user', content: cmd.message } });
    send({ type: 'message_end', message: { role: 'user', content: cmd.message } });
    if (turnNum === 3) {
      // Third turn verifies no stranded steering text leaked in.
      send({ type: 'message_start', message: { role: 'assistant', content: [] } });
      send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'queue=' + steeringQueue.length }], stopReason: 'stop' } });
      send({ type: 'agent_end', messages: [], willRetry: false });
      send({ type: 'agent_settled', aborted: false });
    }
    return true;
  }
  if (type === 'steer') {
    // Simulate pi finishing the turn right before processing steer: turn ends, then steer lands in idle queue.
    send({ type: 'agent_end', messages: [], willRetry: false });
    send({ type: 'agent_settled', aborted: false });
    if (cmd.message === 'stranded') steeringQueue.push(cmd.message);
    ok(type, id, { disposition: 'queued' });
    return true;
  }
  if (type === 'clear_queue') {
    const cleared = steeringQueue.splice(0);
    ok(type, id, { steering: cleared, followUp: [] });
    return true;
  }
  return false;
}
`),
    )
    await wire.request('initialize', { protocolVersion: 1 }, 5_000)
    const { sessionId } = (await wire.request('session/new', { cwd: '.', mcpServers: [] }, 5_000)) as { sessionId: string }

    // Case 1: steer lands in idle queue after turn ends -> clear_queue withdraws it -> promptRequired.
    const firstTurn = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] })
    await new Promise(resolve => setTimeout(resolve, 50))
    const raced = await wire.request(STEER_METHOD, { sessionId, prompt: [{ type: 'text', text: 'stranded' }] }, 5_000)
    await firstTurn
    expect(raced).toEqual({ outcome: 'promptRequired' })

    // Case 2: steer races with turn end and clear_queue reports empty (not withdrawn, not delivered) -> unknown.
    const secondTurn = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'second' }] })
    await new Promise(resolve => setTimeout(resolve, 50))
    const unclear = await wire.request(STEER_METHOD, { sessionId, prompt: [{ type: 'text', text: 'unclear' }] }, 5_000)
    await secondTurn
    expect(unclear).toEqual({ outcome: 'unknown' })

    // Case 3: next turn runs with an empty steering queue.
    await wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'third' }] })
  })

  it('clears a stale steering queue before starting a fresh prompt after a timed-out steer', async () => {
    const clearedBeforePrompt: number[] = []
    const { wire } = await mockPiWire(
      mockHarness(`
let steeringQueue = [];
let clearCount = 0;
function handle(cmd) {
  const { id, type } = cmd;
  if (type === 'prompt' && !String(cmd.message ?? '').startsWith('/latch-permission')) {
    ok(type, id, { disposition: 'started' });
    send({ type: 'agent_start' });
    send({ type: 'message_start', message: { role: 'user', content: cmd.message } });
    send({ type: 'message_end', message: { role: 'user', content: cmd.message } });
    if (cmd.message === 'second') {
      send({ type: 'message_start', message: { role: 'assistant', content: [] } });
      send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'left=' + steeringQueue.length + ',clears=' + clearCount }], stopReason: 'stop' } });
      send({ type: 'agent_end', messages: [], willRetry: false });
      send({ type: 'agent_settled', aborted: false });
    }
    return true;
  }
  if (type === 'steer') {
    // Delay reply past the caller's timeout, then finish turn while stranding the item in pi's queue.
    setTimeout(() => {
      steeringQueue.push(cmd.message);
      send({ type: 'agent_end', messages: [], willRetry: false });
      send({ type: 'agent_settled', aborted: false });
      ok(type, id, { disposition: 'queued' });
    }, 120);
    return true;
  }
  if (type === 'clear_queue') {
    clearCount++;
    const cleared = steeringQueue.splice(0);
    ok(type, id, { steering: cleared, followUp: [] });
    return true;
  }
  return false;
}
`),
      {
        onNotification: (_method, params) => {
          const update = (params as { update?: { sessionUpdate?: string; content?: { text?: string } } }).update
          if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.text?.startsWith('left=')) {
            const match = /^left=(\d+),clears=(\d+)$/u.exec(update.content.text)
            if (match) clearedBeforePrompt.push(Number(match[1]), Number(match[2]))
          }
        },
      },
    )
    await wire.request('initialize', { protocolVersion: 1 }, 5_000)
    const { sessionId } = (await wire.request('session/new', { cwd: '.', mcpServers: [] }, 5_000)) as { sessionId: string }
    const turn1 = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] })
    await new Promise(resolve => setTimeout(resolve, 40))
    await expect(wire.request(STEER_METHOD, { sessionId, prompt: [{ type: 'text', text: 'slow-steer' }] }, 40)).rejects.toBeInstanceOf(
      RequestTimeout,
    )
    await turn1
    await wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'second' }] })
    // Queue was cleared before the second prompt ran (initialize clear_queue=1, plus stale-queue clear>=2), leaving 0 stranded items.
    expect(clearedBeforePrompt[0]).toBe(0)
    expect(clearedBeforePrompt[1]).toBeGreaterThanOrEqual(2)
  })

  it('does not settle prematurely on disposition: handled when an extension command starts an LLM run', async () => {
    const { wire, notifications } = await mockPiWire(
      mockHarness(`
let streaming = false;
function handle(cmd) {
  const { id, type } = cmd;
  if (type === 'get_state') {
    ok(type, id, { model: MODEL, thinkingLevel: 'medium', isStreaming: streaming, isCompacting: false, sessionFile, sessionId: '1', messageCount: 0 });
    return true;
  }
  if (type === 'prompt' && cmd.message === '/ext-run') {
    streaming = true;
    ok(type, id, { disposition: 'handled' });
    // Extension starts streaming asynchronously after returning handled.
    setTimeout(() => {
      send({ type: 'agent_start' });
      send({ type: 'message_start', message: { role: 'assistant', content: [] } });
      send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Extension run output' }], stopReason: 'stop' } });
      streaming = false;
      send({ type: 'agent_end', messages: [], willRetry: false });
      send({ type: 'agent_settled', aborted: false });
    }, 60);
    return true;
  }
  if (type === 'prompt' && cmd.message === '/ext-noop') {
    ok(type, id, { disposition: 'handled' });
    return true;
  }
  return false;
}
`),
    )
    await wire.request('initialize', { protocolVersion: 1 }, 5_000)
    const { sessionId } = (await wire.request('session/new', { cwd: '.', mcpServers: [] }, 5_000)) as { sessionId: string }

    const runResult = await wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '/ext-run' }] })
    expect(runResult).toMatchObject({ stopReason: 'end_turn' })
    const texts = notifications
      .map(entry => (entry.params as { update?: { sessionUpdate?: string; content?: { text?: string } } }).update)
      .filter(update => update?.sessionUpdate === 'agent_message_chunk')
      .map(update => update?.content?.text)
    expect(texts).toContain('Extension run output')

    const noopResult = await wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '/ext-noop' }] })
    expect(noopResult).toMatchObject({ stopReason: 'end_turn' })
  })

  it('re-sends abort after prompt preflight resolves when cancelled during preflight', async () => {
    const { wire } = await mockPiWire(
      mockHarness(`
let streaming = false;
let aborts = 0;
function handle(cmd) {
  const { id, type } = cmd;
  if (type === 'prompt' && !String(cmd.message ?? '').startsWith('/latch-permission')) {
    // Preflight delay: abort arriving before streaming starts is dropped by pi.
    setTimeout(() => {
      streaming = true;
      ok(type, id, { disposition: 'started' });
      send({ type: 'agent_start' });
    }, 100);
    return true;
  }
  if (type === 'abort') {
    aborts++;
    if (!streaming) {
      ok(type, id);
      return true;
    }
    streaming = false;
    send({ type: 'agent_end', messages: [], willRetry: false });
    send({ type: 'agent_settled', aborted: true });
    ok(type, id);
    return true;
  }
  return false;
}
`),
    )
    await wire.request('initialize', { protocolVersion: 1 }, 5_000)
    const { sessionId } = (await wire.request('session/new', { cwd: '.', mcpServers: [] }, 5_000)) as { sessionId: string }

    const turn = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'slow preflight' }] })
    await new Promise(resolve => setTimeout(resolve, 30))
    wire.notify('session/cancel')
    const result = await Promise.race([
      turn,
      new Promise((_, reject) => setTimeout(() => reject(new Error('preflight cancel hung')), 2_000)),
    ])
    expect(result).toMatchObject({ stopReason: 'cancelled' })
  })

  it('validates fork source headers before switch_session and removes orphaned fork files when verification fails', async () => {
    let switchCount = 0
    const { root, wire } = await mockPiWire(
      mockHarness(`
import { writeFileSync } from 'node:fs';
let forkFile;
function handle(cmd) {
  const { id, type } = cmd;
  if (type === 'switch_session') {
    send({ type: 'extension_ui_request', id: 'sw-log', method: 'notify', message: 'switched:' + cmd.sessionPath });
    return ok(type, id, { cancelled: false });
  }
  if (type === 'get_entries') {
    if (cmd.since === undefined) {
      return ok(type, id, {
        entries: [
          { type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: 'first' } },
          { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [] } },
          { type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-01-01T00:01:01.000Z', message: { role: 'user', content: 'second' } },
        ],
        leafId: 'u2',
      });
    }
    // Return an extra non-outside-context entry so endsAt fails after pi created forkFile.
    return ok(type, id, {
      entries: [{ type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-01-01T00:01:01.000Z', message: { role: 'user', content: 'second' } }],
      leafId: 'u2',
    });
  }
  if (type === 'fork') {
    forkFile = process.env.FORK_OUT_FILE;
    const forkId = process.env.FORK_OUT_ID;
    writeFileSync(forkFile, JSON.stringify({ type: 'session', version: 3, id: forkId, timestamp: '2026-01-01T00:01:02.000Z', cwd: process.cwd() }) + '\\n');
    sessionFile = forkFile;
    return ok(type, id, { text: 'second', cancelled: false });
  }
  return false;
}
`),
      {
        onNotification: (_method, params) => {
          const update = (params as { update?: { sessionUpdate?: string; title?: string } }).update
          if (update?.sessionUpdate === 'notice' && update.title?.startsWith('switched:')) switchCount++
        },
      },
    )
    await wire.request('initialize', { protocolVersion: 1 }, 5_000)

    const sessionsDir = join(root, 'sessions')
    await mkdir(sessionsDir, { recursive: true })
    const validId = randomUUID()
    const validSource = join(sessionsDir, `2026-01-01T00-00-00-000Z_${validId}.jsonl`)
    await writeFile(
      validSource,
      `${JSON.stringify({ type: 'session', version: 3, id: validId, timestamp: '2026-01-01T00:00:00.000Z', cwd: root })}\n`,
    )
    const linkToValid = join(sessionsDir, `2026-01-01T00-00-00-000Z_${randomUUID()}.jsonl`)
    await symlink(validSource, linkToValid)
    const danglingLink = join(sessionsDir, `2026-01-01T00-00-00-000Z_${randomUUID()}.jsonl`)
    await symlink(join(sessionsDir, 'does-not-exist.jsonl'), danglingLink)
    const wrongCwd = join(sessionsDir, `2026-01-01T00-00-00-000Z_${randomUUID()}.jsonl`)
    await writeFile(
      wrongCwd,
      `${JSON.stringify({ type: 'session', version: 3, id: 'w', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/elsewhere' })}\n`,
    )
    const oldVersion = join(sessionsDir, `2026-01-01T00-00-00-000Z_${randomUUID()}.jsonl`)
    await writeFile(
      oldVersion,
      `${JSON.stringify({ type: 'session', version: 2, id: 'v2', timestamp: '2026-01-01T00:00:00.000Z', cwd: root })}\n`,
    )

    for (const bad of [linkToValid, danglingLink, wrongCwd, oldVersion]) {
      await expect(
        wire.request(FORK_METHOD, { sessionId: bad, before: '2026-01-01T00:01:00.000Z', mcpServers: [] }, 5_000),
      ).rejects.toBeInstanceOf(ForkRefused)
    }
    // None of the invalid sources ever reached switch_session.
    expect(switchCount).toBe(0)

    // Also verify dangling symlink is refused in session/resume without switch_session.
    await expect(wire.request('session/resume', { sessionId: danglingLink, mcpServers: [] }, 5_000)).rejects.toMatchObject({
      code: RPC.notFound,
    })
    expect(switchCount).toBe(0)

    // Now fork a valid source where endsAt fails after pi created an orphan file: orphan must be deleted, source preserved.
    const orphanId = randomUUID()
    const orphanPath = join(sessionsDir, `2026-01-01T00-01-02-000Z_${orphanId}.jsonl`)
    const root2 = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-orphan-')))
    cleanups.push(() => rm(root2, { recursive: true, force: true }))
    const scriptPath = join(root2, 'orphan-pi.mjs')
    const tmp2 = join(root2, 'tmp')
    await mkdir(tmp2, { mode: 0o700 })
    await writeFile(
      scriptPath,
      mockHarness(`
import { writeFileSync } from 'node:fs';
function handle(cmd) {
  const { id, type } = cmd;
  if (type === 'switch_session') return ok(type, id, { cancelled: false });
  if (type === 'get_entries') {
    if (cmd.since === undefined) {
      return ok(type, id, {
        entries: [
          { type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: 'first' } },
          { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [] } },
          { type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-01-01T00:01:01.000Z', message: { role: 'user', content: 'second' } },
        ],
        leafId: 'u2',
      });
    }
    return ok(type, id, {
      entries: [{ type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-01-01T00:01:01.000Z', message: { role: 'user', content: 'second' } }],
      leafId: 'u2',
    });
  }
  if (type === 'fork') {
    writeFileSync(process.env.FORK_OUT_FILE, JSON.stringify({ type: 'session', version: 3, id: process.env.FORK_OUT_ID, timestamp: '2026-01-01T00:01:02.000Z', cwd: process.cwd() }) + '\\n');
    sessionFile = process.env.FORK_OUT_FILE;
    return ok(type, id, { text: 'second', cancelled: false });
  }
  return false;
}
`),
    )
    const wire2 = PiWire.spawn(
      {
        command: process.execPath,
        args: [scriptPath],
        cwd: root,
        env: { PATH: process.env.PATH ?? '', TMPDIR: tmp2, FORK_OUT_FILE: orphanPath, FORK_OUT_ID: orphanId },
        maxLineBytes: 8 * 1024 * 1024,
        redact: value => value,
      },
      { request: async () => ({}), notification: () => {}, exit: () => {} },
    )
    cleanups.push(async () => {
      if (!wire2.closed) await wire2.stop('kill', 1_000)
    })
    await wire2.request('initialize', { protocolVersion: 1 }, 5_000)
    await expect(
      wire2.request(FORK_METHOD, { sessionId: validSource, before: '2026-01-01T00:01:00.000Z', mcpServers: [] }, 5_000),
    ).rejects.toBeInstanceOf(ForkRefused)
    expect(existsSync(orphanPath)).toBe(false)
    expect(existsSync(validSource)).toBe(true)
  })

  it('bounds select dialog title, option count and option labels so elicitationAsk accepts them and returns the exact option', async () => {
    const longTitle = 'T'.repeat(1200)
    const longOption = 'O'.repeat(700)
    const manyOptions = [longOption, '   ', ...Array.from({ length: 24 }, (_, index) => `opt-${index}`)]
    const entries: ReplayEntry[] = [
      ...opened,
      out('prompt', { message: 'Ask bounded' }),
      answer('prompt', { disposition: 'started' }),
      event('agent_start'),
      {
        type: 'emit_inbound',
        frame: {
          kind: 'request',
          method: 'extension_ui_request',
          params: { method: 'select', title: longTitle, options: manyOptions },
        },
      },
      { type: 'expect_outbound', frame: { kind: 'response', method: 'extension_ui_request', result: { value: longOption } } },
      event('message_start', { message: { role: 'assistant', content: [] } }),
      event('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'Accepted!' }], stopReason: 'stop' } }),
      event('agent_end', { messages: [], willRetry: false }),
      event('agent_settled', { aborted: false }),
      ...stats,
    ]
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-bounds-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const marks = join(root, 'marks')
    const bin = join(root, 'bin')
    await mkdir(marks)
    await fakePrograms(bin, marks)
    setCommandSearch(() => [bin])
    const status = join(root, 'status.json')
    const record: AgentRecord = {
      id: 'pi',
      name: 'pi',
      presetId: 'pi',
      command: process.execPath,
      args: [REPLAY_AGENT],
      env: replayEnv({ transcript: await transcript('select_bounds', [], entries), status, workspace: root }),
      enabled: true,
    }
    const askedQuestions: Array<{ prompt: string; questions: Array<{ label: string; options: Array<{ id: string; label: string }> }> }> = []
    const driver = await activate(createAcpAgentPlugin(record, { stopGraceMs: 300, requestTimeoutMs: 5_000, log: () => {} }), cleanups)
    const bridge = driver.create({
      dataDir: join(root, 'data'),
      workspaceRoot: root,
      tmpRoot: join(root, 'tmp'),
      providerId: 'unused',
      registry: {
        acquire() {
          throw new Error('unused')
        },
      },
      securityEvent: () => {},
      askUser: async ask => {
        askedQuestions.push(ask)
        return {
          text: JSON.stringify({
            kind: 'latch.question-result',
            answers: [{ questionId: ask.questions[0]!.id, optionIds: ['o0'], choices: [ask.questions[0]!.options[0]!.label] }],
          }),
        }
      },
    })
    cleanups.push(() => bridge.close())
    await bridge.start()
    const { launchHash } = await bridge.launchPreview!({ cwd: root })
    const { sessionId } = await bridge.createTask({
      prompt: 'Ask bounded',
      requestId: 'ask-bounded',
      cwd: root,
      expectedLaunchHash: launchHash,
    })
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 5_000 }).toBe('idle')
    expect(askedQuestions).toHaveLength(1)
    expect(askedQuestions[0]!.prompt.length).toBeLessThanOrEqual(1000)
    expect(askedQuestions[0]!.questions[0]!.label.length).toBeLessThanOrEqual(1000)
    expect(askedQuestions[0]!.questions[0]!.options).toHaveLength(20)
    expect(askedQuestions[0]!.questions[0]!.options.every(option => option.label.length <= 500)).toBe(true)
    expect(readReplayStatus(status)?.failure).toBeUndefined()
    expect(readReplayStatus(status)).toMatchObject({ cursor: entries.length, total: entries.length })
  })

  it('marks gated tools pending while awaiting approval (not TOOL_OUTCOME_UNKNOWN on crash) and preserves cancelled confirm status', async () => {
    // 1. Gated tool call interrupted by process exit while awaiting approval -> cancelled (NOT_STARTED), not TOOL_OUTCOME_UNKNOWN.
    const crashRoot = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-gated-crash-')))
    cleanups.push(() => rm(crashRoot, { recursive: true, force: true }))
    const crashScript = join(crashRoot, 'crash-pi.mjs')
    await writeFile(
      crashScript,
      mockHarness(`
function handle(cmd) {
  const { id, type } = cmd;
  if (type === 'prompt' && !String(cmd.message ?? '').startsWith('/latch-permission')) {
    ok(type, id, { disposition: 'started' });
    send({ type: 'agent_start' });
    send({ type: 'tool_execution_start', toolCallId: 'call-g1', toolName: 'bash', args: { command: 'rm -rf dist' } });
    send({
      type: 'extension_ui_request',
      id: 'ui-g1',
      method: 'confirm',
      title: 'bash',
      message: JSON.stringify({ latchGate: 1, toolCallId: 'call-g1', toolName: 'bash', input: { command: 'rm -rf dist' } }),
    });
    setTimeout(() => process.exit(1), 120);
    return true;
  }
  return false;
}
`),
    )
    const crashDriver = await activate(
      createAcpAgentPlugin(
        { id: 'pi', name: 'pi', presetId: 'pi', command: process.execPath, args: [crashScript], env: {}, enabled: true },
        { stopGraceMs: 300, requestTimeoutMs: 5_000, log: () => {} },
      ),
      cleanups,
    )
    const crashBridge = await openBridge(
      crashDriver,
      { dataDir: join(crashRoot, 'data'), workspace: crashRoot, tmpRoot: join(crashRoot, 'tmp') },
      cleanups,
    )
    const { sessionId: crashId } = await crashBridge.createTask({ prompt: 'Run gated', requestId: 'gated-crash', cwd: crashRoot })
    await expect.poll(async () => (await crashBridge.detail(crashId)).summary.status, { timeout: 5_000 }).toBe('failed')
    const gatedRow = (await crashBridge.detail(crashId)).messages.find(message => message.role === 'tool')!
    expect(gatedRow).toMatchObject({ state: 'cancelled' })
    expect(gatedRow.tool?.output).toContain('TOOL_NOT_STARTED')
    expect(gatedRow.tool?.output).not.toContain('TOOL_OUTCOME_UNKNOWN')

    // 2. Non-gate confirm cancelled by user stop -> stays cancelled, never overwritten to failed.
    const cancelRoot = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-confirm-cancel-')))
    cleanups.push(() => rm(cancelRoot, { recursive: true, force: true }))
    const cancelScript = join(cancelRoot, 'cancel-confirm-pi.mjs')
    await writeFile(
      cancelScript,
      mockHarness(`
function handle(cmd) {
  const { id, type } = cmd;
  if (type === 'prompt' && !String(cmd.message ?? '').startsWith('/latch-permission')) {
    ok(type, id, { disposition: 'started' });
    send({ type: 'agent_start' });
    send({ type: 'extension_ui_request', id: 'ui-c1', method: 'confirm', title: 'Proceed?', message: 'Extension check' });
    return true;
  }
  if (type === 'abort') {
    send({ type: 'agent_end', messages: [], willRetry: false });
    send({ type: 'agent_settled', aborted: true });
    ok(type, id);
    return true;
  }
  return false;
}
`),
    )
    const cancelDriver = await activate(
      createAcpAgentPlugin(
        { id: 'pi', name: 'pi', presetId: 'pi', command: process.execPath, args: [cancelScript], env: {}, enabled: true },
        { stopGraceMs: 300, requestTimeoutMs: 5_000, log: () => {} },
      ),
      cleanups,
    )
    const bridge = await openBridge(
      cancelDriver,
      { dataDir: join(cancelRoot, 'data'), workspace: cancelRoot, tmpRoot: join(cancelRoot, 'tmp') },
      cleanups,
    )
    const { sessionId } = await bridge.createTask({ prompt: 'Need confirm', requestId: 'confirm-cancel', cwd: cancelRoot })
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 5_000 }).toBe('waiting-approval')
    await bridge.cancel(sessionId)
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 5_000 }).toBe('cancelled')
    const confirmRow = (await bridge.detail(sessionId)).messages.find(message => message.role === 'tool')!
    expect(confirmRow.state).toBe('cancelled')

    // 3. Gated tool allowed -> transitions back to in_progress and settles completed.
    const allowUpdates: Array<{ sessionUpdate?: string; toolCallId?: string; status?: string }> = []
    const { wire: allowWire } = await mockPiWire(
      mockHarness(`
function handle(cmd) {
  const { id, type } = cmd;
  if (type === 'prompt' && !String(cmd.message ?? '').startsWith('/latch-permission')) {
    ok(type, id, { disposition: 'started' });
    send({ type: 'agent_start' });
    send({ type: 'tool_execution_start', toolCallId: 'call-a1', toolName: 'bash', args: { command: 'echo hi' } });
    send({
      type: 'extension_ui_request',
      id: 'ui-a1',
      method: 'confirm',
      title: 'bash',
      message: JSON.stringify({ latchGate: 1, toolCallId: 'call-a1', toolName: 'bash', input: { command: 'echo hi' } }),
    });
    return true;
  }
  if (type === 'extension_ui_response' && id === 'ui-a1') {
    send({ type: 'tool_execution_end', toolCallId: 'call-a1', toolName: 'bash', isError: false, result: { content: [{ type: 'text', text: 'hi' }] } });
    send({ type: 'agent_end', messages: [], willRetry: false });
    send({ type: 'agent_settled', aborted: false });
    return true;
  }
  return false;
}
`),
      {
        onRequest: async () => ({ outcome: { outcome: 'selected', optionId: 'yes' } }),
        onNotification: (_method, params) => {
          const update = (params as { update?: { sessionUpdate?: string; toolCallId?: string; status?: string } }).update
          if (update?.toolCallId === 'call-a1') allowUpdates.push(update)
        },
      },
    )
    await allowWire.request('initialize', { protocolVersion: 1 }, 5_000)
    const { sessionId: allowSid } = (await allowWire.request('session/new', { cwd: '.', mcpServers: [] }, 5_000)) as {
      sessionId: string
    }
    await allowWire.request('session/prompt', { sessionId: allowSid, prompt: [{ type: 'text', text: 'allow gated' }] })
    expect(allowUpdates.map(item => item.status)).toEqual(['in_progress', 'pending', 'in_progress', 'completed'])

    // 4. Non-gate confirm arriving outside any turn never emits a stray tool_call_update.
    const { wire, notifications } = await mockPiWire(
      mockHarness(`
function handle(cmd) {
  if (cmd.type === 'new_session') {
    setTimeout(() => send({ type: 'extension_ui_request', id: 'idle-c', method: 'confirm', title: 'Stray?', message: 'Idle' }), 10);
    return ok(cmd.type, cmd.id, { cancelled: false });
  }
  return false;
}
`),
      { onRequest: async () => ({ outcome: { outcome: 'cancelled' } }) },
    )
    await wire.request('initialize', { protocolVersion: 1 }, 5_000)
    await wire.request('session/new', { cwd: '.', mcpServers: [] }, 5_000)
    // Re-open to trigger new_session's stray idle confirm while no turn is active.
    await wire.request('session/new', { cwd: '.', mcpServers: [] }, 5_000)
    await new Promise(resolve => setTimeout(resolve, 60))
    const strayUpdates = notifications.filter(
      entry => (entry.params as { update?: { sessionUpdate?: string } }).update?.sessionUpdate === 'tool_call_update',
    )
    expect(strayUpdates).toEqual([])
  })

  it('propagates timeout, cancellation and close errors from readGate instead of returning an unverified session', async () => {
    const { wire: timeoutWire } = await mockPiWire(
      mockHarness(`
function handle(cmd) {
  if (cmd.type === 'get_commands') return true; // Never answer.
  return false;
}
`),
    )
    await timeoutWire.request('initialize', { protocolVersion: 1 }, 5_000)
    await expect(timeoutWire.request('session/new', { cwd: '.', mcpServers: [] }, 120)).rejects.toBeInstanceOf(RequestTimeout)

    const { wire: abortWire } = await mockPiWire(
      mockHarness(`
function handle(cmd) {
  if (cmd.type === 'get_commands') return true; // Never answer.
  return false;
}
`),
    )
    await abortWire.request('initialize', { protocolVersion: 1 }, 5_000)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 40)
    await expect(abortWire.request('session/new', { cwd: '.', mcpServers: [] }, 5_000, controller.signal)).rejects.toMatchObject({
      code: RPC.cancelled,
    })

    const { wire: closeWire } = await mockPiWire(
      mockHarness(`
function handle(cmd) {
  if (cmd.type === 'get_commands') { process.exit(1); return true; }
  return false;
}
`),
    )
    await closeWire.request('initialize', { protocolVersion: 1 }, 5_000)
    await expect(closeWire.request('session/new', { cwd: '.', mcpServers: [] }, 5_000)).rejects.toBeInstanceOf(ConnectionClosed)
  })

  it('keeps the active model selectable when get_available_models returns more than 500 models', async () => {
    const active = { id: 'model-505', name: 'Model 505', provider: 'openai', reasoning: true, contextWindow: 128_000 }
    const catalog = [
      ...Array.from({ length: 505 }, (_, index) => ({
        id: `model-${index}`,
        name: `Model ${index}`,
        provider: 'openai',
        reasoning: false,
        contextWindow: 128_000,
      })),
      active,
      { id: 'model-506', name: 'Model 506', provider: 'openai', reasoning: false, contextWindow: 128_000 },
    ]
    const bigState = { ...STATE, model: active }
    const entries: ReplayEntry[] = [
      out('get_state'),
      answer('get_state', bigState),
      out('clear_queue'),
      answer('clear_queue', { steering: [], followUp: [] }),
      out('get_state'),
      answer('get_state', bigState),
      out('get_available_models'),
      answer('get_available_models', { models: catalog }),
      out('get_available_thinking_levels'),
      answer('get_available_thinking_levels', { levels: ['off', 'medium'] }),
      ...gateRead('ask'),
      ...commandReply('hi', bigState),
    ]
    const { bridge, root, settledDetail } = await piFixture(entries)
    const { sessionId } = await bridge.createTask({ prompt: 'hi', requestId: 'many-models', cwd: root })
    const detail = await settledDetail(sessionId)
    const modelOption = detail.config?.find(option => option.category === 'model')
    expect(modelOption?.currentValue).toBe('openai/model-505')
    expect(modelOption?.options).toHaveLength(500)
    expect(modelOption?.options.find(option => option.value === 'openai/model-505')?.name).toBe('Model 505')
    expect(detail.summary.model).toBe('Model 505')
  })

  it('re-applies earlier model and thinking choices after idle restart of a warmed pre-conversation session', async () => {
    const ALT_MODEL = { id: 'gpt-5.5', name: 'GPT-5.5', provider: 'openai', reasoning: true, contextWindow: 400_000 }
    const openState = (currentModel: typeof MODEL, level: string, withSwitch: boolean): ReplayEntry[] => [
      out('get_state'),
      answer('get_state', { ...STATE, model: currentModel, thinkingLevel: level }),
      out('clear_queue'),
      answer('clear_queue', { steering: [], followUp: [] }),
      ...(withSwitch ? [out('switch_session', { sessionPath: FILE }), answer('switch_session', { cancelled: false })] : []),
      out('get_state'),
      answer('get_state', { ...STATE, model: currentModel, thinkingLevel: level }),
      out('get_available_models'),
      answer('get_available_models', { models: [MODEL, ALT_MODEL] }),
      out('get_available_thinking_levels'),
      answer('get_available_thinking_levels', { levels: ['off', 'low', 'medium', 'high'] }),
      ...gateRead('ask'),
    ]
    const entries: ReplayEntry[] = [
      // 1. Warmed session starts on default MODEL + medium; person picks ALT_MODEL + high before any message.
      ...openState(MODEL, 'medium', false),
      out('set_model', { provider: 'openai', modelId: 'gpt-5.5' }),
      answer('set_model', ALT_MODEL),
      out('get_state'),
      answer('get_state', { ...STATE, model: ALT_MODEL, thinkingLevel: 'medium' }),
      out('get_available_thinking_levels'),
      answer('get_available_thinking_levels', { levels: ['off', 'low', 'medium', 'high'] }),
      out('set_thinking_level', { level: 'high' }),
      answer('set_thinking_level'),
      out('get_state'),
      answer('get_state', { ...STATE, model: ALT_MODEL, thinkingLevel: 'high' }),
      // 2. Process restarts (file wasn't written yet, so switch_session opens empty with defaults MODEL + medium).
      { type: 'runtime_exit' },
      ...openState(MODEL, 'medium', true),
      // 3. Latch re-applies ALT_MODEL and high before sending the first prompt.
      out('set_model', { provider: 'openai', modelId: 'gpt-5.5' }),
      answer('set_model', ALT_MODEL),
      out('get_state'),
      answer('get_state', { ...STATE, model: ALT_MODEL, thinkingLevel: 'medium' }),
      out('get_available_thinking_levels'),
      answer('get_available_thinking_levels', { levels: ['off', 'low', 'medium', 'high'] }),
      out('set_thinking_level', { level: 'high' }),
      answer('set_thinking_level'),
      out('get_state'),
      answer('get_state', { ...STATE, model: ALT_MODEL, thinkingLevel: 'high' }),
      ...commandReply('Earlier conversation\n\nFirst message', { ...STATE, model: ALT_MODEL, thinkingLevel: 'high' }),
    ]
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-warm-reset-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const marks = join(root, 'marks')
    const bin = join(root, 'bin')
    await mkdir(marks)
    await fakePrograms(bin, marks)
    setCommandSearch(() => [bin])
    const status = join(root, 'status.json')
    const record: AgentRecord = {
      id: 'pi',
      name: 'pi',
      presetId: 'pi',
      command: process.execPath,
      args: [REPLAY_AGENT],
      env: replayEnv({ transcript: await transcript('warm_reset', [], entries), status, workspace: root }),
      enabled: true,
    }
    const driver = await activate(createAcpAgentPlugin(record, { stopGraceMs: 300, requestTimeoutMs: 5_000, log: () => {} }), cleanups)
    const paths = { dataDir: join(root, 'data'), workspace: root, tmpRoot: join(root, 'tmp') }
    const firstBridge = await openBridge(driver, paths, cleanups)
    const { sessionId } = await firstBridge.createTask({
      prompt: '',
      seed: 'Earlier conversation\n\n',
      requestId: 'warm-init',
      cwd: root,
    })
    expect(await firstBridge.warm!(sessionId)).toBe(true)
    await firstBridge.setConfig!(sessionId, 'model', 'openai/gpt-5.5')
    await firstBridge.setConfig!(sessionId, 'thought_level', 'high')
    await firstBridge.close()

    const secondBridge = await openBridge(driver, paths, cleanups)
    await secondBridge.prompt(sessionId, 'First message', 'p1')
    await expect.poll(async () => (await secondBridge.detail(sessionId)).summary.status, { timeout: 5_000 }).toBe('idle')
    const detail = await secondBridge.detail(sessionId)
    expect(detail.config?.find(option => option.category === 'model')?.currentValue).toBe('openai/gpt-5.5')
    expect(detail.config?.find(option => option.category === 'thought_level')?.currentValue).toBe('high')
    expect(readReplayStatus(status)?.failure).toBeUndefined()
    expect(readReplayStatus(status)).toMatchObject({ cursor: entries.length, total: entries.length })
  })

  it('clears stale pre-compaction contextUsed after /compact on a routed pi session', async () => {
    const models = await startFakeModels({ replies: [{ text: 'routed reply' }] })
    cleanups.push(() => models.close())
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-routed-compact-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const sessions = join(root, 'sessions')
    const tmpRoot = join(root, 'tmp')
    await mkdir(sessions)
    await mkdir(tmpRoot, { mode: 0o700 })
    const wrapper = join(root, 'pi')
    await writeFile(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_PI_AGENT}' "$@"\n`, { mode: 0o755 })
    setLoginPrograms(name => (name === 'pi' ? wrapper : undefined))
    const token = `lmg1.${'r'.repeat(43)}`
    let taken = 0
    const modelGateway: ModelGateway = {
      open: ({ route }) => ({
        baseURL: route.wire === 'responses' || route.wire === 'chat-completions' ? `${models.origin}/v1` : models.origin,
        token,
        models: ['fake-model'],
        modelCapabilities: { 'fake-model': { contextTokens: 64_000 } },
        active: () => true,
        requests: () => models.requests.filter(request => request.key === token).length,
        takeTurn: () => {
          const fresh = models.requests.filter(request => request.key === token).slice(taken)
          taken += fresh.length
          return { requests: fresh.length, models: fresh.length ? [{ model: 'fake-model', requests: fresh.length }] : [] }
        },
        close: () => {},
      }),
    }
    const driver = await activate(
      createAcpAgentPlugin(
        {
          id: 'pi',
          name: 'pi',
          presetId: 'pi',
          command: wrapper,
          args: [],
          env: {
            FAKE_PI_GATEWAY: '1',
            FAKE_PI_SESSIONS: sessions,
            PI_GATEWAY_CONTEXT_TOKENS: '32768',
            PI_GATEWAY_OUTPUT_TOKENS: '4096',
          },
          enabled: true,
        },
        { stopGraceMs: 300, requestTimeoutMs: 5_000, log: () => {} },
      ),
      cleanups,
    )
    const bridge = driver.create({
      dataDir: join(root, 'data'),
      workspaceRoot: root,
      tmpRoot,
      providerId: 'unused',
      registry: {
        acquire() {
          throw new Error('unused')
        },
      },
      modelGateway,
      securityEvent: () => {},
    })
    cleanups.push(() => bridge.close())
    await bridge.start()
    const route: ModelRoute = { providerId: 'svc', model: 'fake-model', wire: 'responses', origin: models.origin }
    const { launchHash } = await bridge.launchPreview!({ cwd: root, modelRoute: route })
    const { sessionId } = await bridge.createTask({
      prompt: 'model first',
      requestId: 'r1',
      cwd: root,
      modelRoute: route,
      expectedLaunchHash: launchHash,
    })
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 8_000 }).toBe('idle')
    const before = await bridge.detail(sessionId)
    expect(before.usageReport?.contextUsed).toBe(120)
    expect(before.usageReport).toMatchObject({ contextSize: 64_000, configuredContextSize: true })
    expect(before.usageReport?.cost).toBeUndefined()
    expect(before.windowSteps).toMatchObject([
      {
        sequence: 1,
        used: 120,
        size: 64_000,
        configuredSize: true,
        source: 'acp',
      },
    ])

    await bridge.prompt(sessionId, '/compact Keep summary', 'r2')
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 8_000 }).not.toBe('running')
    const after = await bridge.detail(sessionId)
    expect(after.summary.status, JSON.stringify(after.messages)).toBe('idle')
    expect(after.usageReport?.contextUsed).toBeUndefined()
    expect(after.usageReport).toMatchObject({ contextSize: 64_000, configuredContextSize: true })
    expect(after.usageReport?.cost).toBeUndefined()
    expect(after.contextEvents?.at(-1)).toMatchObject({
      source: 'acp',
      status: 'completed',
      trigger: 'manual',
    })
  })
})
