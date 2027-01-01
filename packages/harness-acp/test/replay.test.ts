import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_PRESETS, type DriverTaskDetail, type Message } from '@latch-code/protocol'
import { formatTranscript, readTranscript, replayFixtures, type ReplayEntry, type Transcript } from '@latch-code/testkit'
import { forgetCommandLookups, setCommandSearch } from '../src/index.ts'
import { replayHandshake, replayTranscript } from './helpers/replay.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  setCommandSearch(undefined)
  forgetCommandLookups()
})

const pi = (transcript: Transcript) => transcript.header.protocol === 'pi-rpc'
const inbound = (transcript: Transcript, kind: string): Array<Record<string, unknown>> =>
  transcript.entries.flatMap((entry: ReplayEntry) => {
    if (entry.type !== 'emit_inbound' || entry.frame.method !== 'session/update') return []
    const update = (entry.frame.params as { update: Record<string, unknown> }).update
    return update.sessionUpdate === kind ? [update] : []
  })
/** pi's pieces of each reply, in order: `text_delta` or `thinking_delta`. */
const piDeltas = (transcript: Transcript, type: string): string[][] => {
  const replies: string[][] = []
  for (const entry of transcript.entries) {
    if (entry.type !== 'emit_inbound') continue
    const params = (entry.frame.params ?? {}) as { message?: { role?: string }; assistantMessageEvent?: { type?: string; delta?: string } }
    if (entry.frame.method === 'message_start' && params.message?.role === 'assistant') replies.push([])
    if (entry.frame.method === 'message_update' && params.assistantMessageEvent?.type === type)
      replies.at(-1)!.push(params.assistantMessageEvent.delta ?? '')
  }
  return replies
}
const chunkText = (transcript: Transcript, kind: string) =>
  pi(transcript)
    ? piDeltas(transcript, kind === 'agent_message_chunk' ? 'text_delta' : 'thinking_delta')
        .flat()
        .join('')
    : inbound(transcript, kind)
        .map(update => (update.content as { text?: string }).text ?? '')
        .join('')
/** The text of each reply the agent wrote, as a person reads them. */
const replies = (transcript: Transcript) =>
  pi(transcript)
    ? piDeltas(transcript, 'text_delta')
        .map(pieces => pieces.join(''))
        .filter(Boolean)
    : inbound(transcript, 'agent_message_chunk').map(update => (update.content as { text: string }).text)
/** Where each process begins: the first entry, and the one after each exit. */
const starts = (transcript: Transcript) => [
  0,
  ...transcript.entries.flatMap((entry, index) =>
    entry.type === 'runtime_exit' && index + 1 < transcript.entries.length ? [index + 1] : [],
  ),
]
const assistants = (detail: DriverTaskDetail) => detail.messages.filter(message => message.role === 'assistant')
const tools = (detail: DriverTaskDetail) => detail.messages.filter(message => message.role === 'tool')
const system = (detail: DriverTaskDetail) => detail.messages.filter(message => message.role === 'system')

/** What a person must see after each scenario, whichever harness played it. */
const SCENARIOS: Record<string, (detail: DriverTaskDetail, transcript: Transcript, listed?: string[]) => void> = {
  simple(detail, transcript) {
    expect(detail.summary.status).toBe('idle')
    // One reply, its thinking with it, in the words the agent sent.
    expect(assistants(detail)).toHaveLength(1)
    expect(assistants(detail)[0]!.text).toBe(chunkText(transcript, 'agent_message_chunk'))
    const thinking = chunkText(transcript, 'agent_thought_chunk')
    if (thinking) expect(assistants(detail)[0]!.reasoning).toBe(thinking)
    expect(detail.config?.some(option => option.category === 'model')).toBe(true)
    if (transcript.header.harness === 'pi') {
      expect(detail.commands?.map(command => command.name)).toEqual(['compact', 'name', 'export', 'check-project'])
      expect(JSON.stringify(detail.commands)).not.toContain('/extensions/')
    }
    // Copilot reports `allow_all` and an autopilot mode, both of which approve everything: neither is offered.
    if (transcript.header.harness === 'copilot') {
      expect(detail.config?.map(option => option.id)).not.toContain('allow_all')
      const modes = detail.config?.find(option => option.category === 'mode')?.options.map(option => option.value.split('#').at(-1))
      expect(modes).toEqual(['agent', 'plan'])
      expect(detail.messages[0]?.turn?.usage).toMatchObject({ inputTokens: 1200, outputTokens: 8, cacheReadTokens: 1000 })
    }
    // Where Latch reads the mode back, the agent reported the one Latch expects before the turn, and nothing drifted.
    if (detail.permission?.readback === 'mode') {
      expect(detail.permission.drift).toBeUndefined()
      expect(detail.config?.find(option => option.category === 'mode')?.currentValue).toBe(detail.permission.expectedMode)
    }
  },
  tool_approve(detail, transcript) {
    expect(detail.summary.status).toBe('idle')
    const ran = tools(detail).filter(message => message.tool?.decision)
    expect(ran).toHaveLength(1)
    expect(ran[0]).toMatchObject({ state: 'completed', tool: { decision: { outcome: 'allowed' } } })
    // Named as the agent names it: its tool name where it gives one, never just "other".
    const call = inbound(transcript, 'tool_call')[0]!
    const meta = call._meta as { toolName?: string } | undefined
    const named = (call.name as string | undefined) ?? meta?.toolName ?? (call.kind === 'other' ? call.title : call.kind)
    expect(ran[0]!.toolName).toBe(named)
  },
  tool_reject(detail) {
    expect(detail.summary.status).toBe('idle')
    expect(tools(detail)).toHaveLength(1)
    expect(tools(detail)[0]).toMatchObject({ state: 'failed', tool: { decision: { outcome: 'rejected' } } })
  },
  stop_mid_tool(detail) {
    expect(detail.summary.status).toBe('cancelled')
    expect(tools(detail).length).toBeGreaterThan(0)
    expect(tools(detail).every(message => message.state !== 'running' && message.state !== 'queued')).toBe(true)
  },
  // A plan the agent asks the person to accept in its own request, outside ACP's permission request.
  plan_approve(detail) {
    expect(detail.summary.status).toBe('idle')
    const plan = tools(detail).find(message => message.tool?.decision)
    expect(plan).toMatchObject({ state: 'completed', tool: { decision: { outcome: 'allowed' } } })
    expect(detail.plan?.map(entry => entry.status)).toEqual(['completed', 'in_progress'])
    expect(system(detail)).toEqual([])
  },
  auth_required(detail) {
    expect(detail.summary.status).toBe('failed')
    expect(detail.summary.runEnd?.reason).toBe('login-required')
    expect(
      system(detail)
        .map(message => message.text)
        .join('\n'),
    ).toContain('还没登录')
  },
  notice(detail, transcript) {
    expect(detail.summary.status).toBe('idle')
    const notes = system(detail).map(message => message.text)
    for (const notice of inbound(transcript, 'notice')) expect(notes.some(text => text.includes(notice.title as string))).toBe(true)
    expect(notes.some(text => text.includes('in ~/.codex/config.toml'))).toBe(true)
    expect(
      assistants(detail)
        .map(message => message.text)
        .join(''),
    ).toBe(chunkText(transcript, 'agent_message_chunk'))
  },
  compaction(detail) {
    expect(detail.summary.status).toBe('idle')
    expect(detail.contextEvents).toEqual([
      {
        id: expect.stringMatching(/^[a-f\d]{64}$/u),
        at: expect.any(String),
        status: 'completed',
        source: 'acp',
        turnId: detail.messages[0]?.id,
      },
    ])
    expect(detail.messages[0]?.turn?.contextWindow).toMatchObject({ used: 1950, size: 272000, source: 'acp', epoch: 1 })
    const rows = detail.messages.map((message: Message) => `${message.role}:${message.text}`)
    // One row, between the text before it and the text after it, with its final state.
    expect(rows).toEqual([
      'user:Say hello',
      'assistant:Looking at the repository.',
      'system:Codex 已压缩上下文',
      'assistant:Hello after compacting.',
    ])
  },
  // pi's own `/compact`, run by its RPC command: the message stays, the compaction row says how it went, and the turn
  // does not fail with it.
  compact_command(detail) {
    expect(detail.summary.status).toBe('idle')
    expect(detail.messages.map((message: Message) => `${message.role}:${message.text}`)).toEqual([
      'user:Say hello',
      'assistant:Hello!',
      'user:/compact Keep the test names',
      'system:pi 已压缩上下文\n## Goal\nSay hello.\n\n## Progress\n- Greeted the user.\n\n## Keep\n- The test names.',
    ])
    expect(detail.commands?.filter(command => command.idleOnly).map(command => command.name)).toEqual(['compact', 'name', 'export'])
    // pi knows the context's size again only once a reply follows the compaction.
    expect(detail.usageReport?.contextUsed).toBeUndefined()
    expect(detail.usageReport?.contextSize).toBe(200000)
  },
  compact_failed(detail) {
    expect(detail.summary.status).toBe('idle')
    expect(detail.contextEvents).toMatchObject([{ status: 'failed', source: 'acp', turnId: detail.messages[2]?.id }])
    expect(detail.messages.map((message: Message) => `${message.role}:${message.text}`).slice(2)).toEqual([
      'user:/compact',
      'system:pi 压缩上下文失败：Nothing to compact (session too small)',
    ])
  },
  // One of pi's extensions cancelled it.
  compact_cancelled(detail) {
    expect(detail.summary.status).toBe('idle')
    expect(detail.contextEvents).toMatchObject([{ status: 'cancelled', source: 'acp', turnId: detail.messages[2]?.id }])
    expect(detail.messages.map((message: Message) => `${message.role}:${message.text}`).slice(2)).toEqual([
      'user:/compact Drop the tool output',
      'system:pi 已取消压缩上下文',
    ])
  },
  resume(detail, transcript) {
    expect(detail.summary.status).toBe('idle')
    expect(assistants(detail).map(message => message.text)).toEqual(replies(transcript))
  },
  // Text added while a call runs is the person's, in the turn, before the reply that follows it.
  steer(detail, transcript) {
    expect(detail.summary.status).toBe('idle')
    const added = detail.messages.findIndex(message => message.role === 'user' && message.steered)
    expect(detail.messages[added]).toMatchObject({ text: 'Also update the README' })
    expect(tools(detail).every(message => message.state === 'completed')).toBe(true)
    expect(detail.messages.findLastIndex(message => message.role === 'assistant')).toBeGreaterThan(added)
    expect(assistants(detail).at(-1)!.text).toBe(replies(transcript).at(-1))
    expect(system(detail)).toEqual([])
  },
  // A question from one of the harness's extensions is the person's to answer, like a permission request.
  extension_confirm(detail) {
    expect(detail.summary.status).toBe('idle')
    const asked = tools(detail).find(message => message.tool?.decision)
    expect(asked).toMatchObject({ state: 'completed', tool: { decision: { outcome: 'allowed' } } })
    expect(tools(detail).every(message => message.state === 'completed')).toBe(true)
    // pi asks through Latch's own extension, and its other extensions run outside it.
    expect(detail.permission).toMatchObject({ approvals: 'prompts', readback: 'mode', expectedMode: 'ask' })
    expect(detail.permission?.notes).toContain('pi 的其他扩展在 Latch 的询问之外运行，它们可以自己执行任何事')
  },
  model_switch(detail) {
    expect(detail.summary.status).toBe('idle')
    const model = detail.config?.find(option => option.category === 'model')
    expect(model?.currentValue).toBe('openai/gpt-5.5')
    expect(detail.summary.model).toBe('GPT-5.5')
    // What the new model thinks with, as pi lists it for that model.
    expect(detail.config?.find(option => option.category === 'thought_level')?.options.map(option => option.value)).toContain('xhigh')
    expect(assistants(detail)).toHaveLength(2)
  },
  process_exit_mid_turn(detail) {
    expect(detail.summary.status).toBe('failed')
    expect(detail.summary.runEnd?.reason).toBe('process-exited')
    // A command that was running when the agent went away may have done anything: it says so, and is not left running.
    expect(tools(detail)).toHaveLength(1)
    expect(tools(detail)[0]).toMatchObject({ state: 'failed', tool: { output: expect.stringContaining('结果未知') } })
  },
  subagent_ask(detail) {
    expect(detail.summary.status).toBe('idle')
    // The subagent is one row where it began; its call, and the answer the person gave it, are among its steps.
    const row = tools(detail).find(message => message.subagent)
    expect(row).toMatchObject({ state: 'completed', subagent: { title: 'worker', description: 'Run the test suite', status: 'done' } })
    expect(row!.subagent!.steps.find(step => step.tool?.decision)).toMatchObject({
      state: 'completed',
      tool: { decision: { outcome: 'allowed' } },
    })
    expect(row!.subagent!.steps.at(-1)).toMatchObject({ role: 'assistant', text: 'All 12 tests pass.' })
    expect(tools(detail).every(message => message.state === 'completed')).toBe(true)
    expect(
      tools(detail)
        .filter(message => !message.subagent)
        .some(message => message.tool?.decision),
    ).toBe(false)
  },
  // OpenCode 2.x sends the subagent's work on the session that started it, marked as the subagent's.
  subagent_projected_ask(detail) {
    expect(detail.summary.status).toBe('idle')
    const row = tools(detail).find(message => message.subagent)
    expect(row).toMatchObject({ state: 'completed', subagent: { title: 'Run the tests', status: 'done' } })
    const steps = row!.subagent!.steps
    expect(steps.find(step => step.tool?.decision)).toMatchObject({
      toolName: 'shell',
      state: 'completed',
      tool: { title: 'npm test', decision: { outcome: 'allowed' } },
    })
    expect(steps.at(-1)).toMatchObject({ role: 'assistant', text: 'All 12 tests pass.' })
    // Starting it was the session's own call, asked about there; the subagent's call is only among its steps.
    const own = tools(detail).filter(message => !message.subagent)
    expect(own.map(message => message.toolName)).toEqual(['subagent'])
    expect(own[0]).toMatchObject({ state: 'completed', tool: { decision: { outcome: 'allowed' } } })
    expect(assistants(detail).map(message => message.text)).toEqual(['The subagent ran the tests: all 12 pass.'])
  },
  // A subagent in the background asks after the turn ended; the person answers it there, and the session is idle again.
  subagent_ask_after_turn(detail) {
    expect(detail.summary.status).toBe('idle')
    const ended = detail.messages.find(message => message.role === 'user')!.turn!.endedAt
    const row = tools(detail).find(message => message.subagent)
    // It said it went on; nobody can say how it is now.
    expect(row!.subagent).toMatchObject({ title: 'Check the build', status: 'unknown' })
    const asked = row!.subagent!.steps.find(step => step.tool?.decision)
    expect(asked).toMatchObject({ toolName: 'shell', tool: { title: 'npm run build', decision: { outcome: 'allowed' } } })
    expect(Date.parse(asked!.tool!.decision!.at)).toBeGreaterThanOrEqual(Date.parse(ended!))
    expect(
      tools(detail)
        .filter(message => !message.subagent)
        .map(message => message.state),
    ).toEqual(['completed'])
  },
  // Stopping answers the subagent's open request as cancelled; its call failed because of the stop.
  subagent_stop(detail) {
    expect(detail.summary.status).toBe('cancelled')
    const row = tools(detail).find(message => message.subagent)
    expect(row).toMatchObject({ state: 'cancelled', subagent: { title: 'Run the tests', status: 'cancelled' } })
    expect(row!.subagent!.steps.every(step => step.state !== 'running' && step.state !== 'queued')).toBe(true)
    expect(row!.subagent!.steps.find(step => step.toolName === 'shell')).toMatchObject({ state: 'failed' })
    expect(tools(detail).every(message => message.state !== 'running' && message.state !== 'queued')).toBe(true)
  },
  // An earlier session of the harness's own, listed, loaded and adopted through its adapter, then continued.
  history_adopt(detail, _transcript, listed) {
    // The session that stores folder grants of its own is not offered: a load without them would rewrite it.
    expect(listed).toEqual(['ses_ext'])
    expect(detail.summary.status).toBe('idle')
    const adopted = detail.messages.filter(message => message.imported)
    expect(adopted.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    // Thinking is not kept (masking of keys in a replay is `history.test.ts`'s, with keys made at run time).
    expect(adopted.every(message => message.reasoning === undefined)).toBe(true)
    expect(JSON.stringify(adopted)).not.toContain('The session check looks wrong.')
    expect(adopted[2]).toMatchObject({ role: 'tool', state: 'completed', tool: { title: 'printenv' } })
    expect(adopted[3]!.text).toBe('The bug is in the session check.')
    // The turn after it is Latch's own, on the same session.
    const own = detail.messages.filter(message => !message.imported && message.role !== 'system')
    expect(own.map(message => [message.role, message.text])).toEqual([
      ['user', 'Add a test for it'],
      ['assistant', 'Added a test for the session check.'],
    ])
  },
}

/** The scenario `pnpm harness:record` records with no model: the launch test, which opens no session. */
const HANDSHAKE = 'handshake'

/**
 * Plays a handshake through the real launch test: the agent's recorded answer is accepted, the driver's schema reads
 * everything of it that it has a key for, and the report says what the answer says.
 */
async function expectHandshake(path: string) {
  const { result, expected, lost, status, marks } = await replayHandshake(path, cleanups)
  expect(status?.failure).toBeUndefined()
  expect(status).toMatchObject({ cursor: status?.total, starts: [{ argv: [], at: 0 }] })
  // Only the replay agent ran: no version or login command of the preset's.
  expect(marks).toEqual([])
  expect(result.diagnostic).toBeUndefined()
  expect(lost).toEqual([])
  expect(result).toMatchObject(expected)
  expect(result.authMethods).toEqual(expected.authMethods)
  return result
}

describe('replaying each harness', () => {
  const fixtures = replayFixtures()

  it('has a fixture for every preset, and every fixture says how it was made', () => {
    expect(new Set(fixtures.map(fixture => fixture.harness))).toEqual(new Set(AGENT_PRESETS.map(preset => preset.id)))
    for (const fixture of fixtures) {
      const { header } = readTranscript(fixture.path)
      // pi has no adapter: its transcripts are in its own RPC.
      expect(header).toMatchObject({
        harness: fixture.harness,
        scenario: fixture.scenario,
        protocol: fixture.harness === 'pi' ? 'pi-rpc' : 'acp',
        version: 1,
      })
      expect(['hand-written', 'recorded']).toContain(header.source)
      expect(header.basis.length).toBeGreaterThan(0)
      // A handshake is worth keeping only as the real agent said it: nobody writes one from a protocol description.
      if (fixture.scenario === HANDSHAKE) expect(header, fixture.path).toMatchObject({ source: 'recorded', steps: [{ step: 'probe' }] })
      else expect(SCENARIOS[fixture.scenario], `no expectations for ${fixture.scenario}`).toBeDefined()
      // A version line's directory holds frames of that major version only.
      if (fixture.line) expect(header.agent.version.split('.')[0], fixture.path).toBe(fixture.line.split('.')[0])
    }
  })

  for (const fixture of fixtures) {
    it([fixture.harness, fixture.line, fixture.scenario].filter(Boolean).join('/'), async () => {
      if (fixture.scenario === HANDSHAKE) return void (await expectHandshake(fixture.path))
      const { transcript, detail, pending, status, bin, marks, listed } = await replayTranscript(fixture.path, cleanups)
      expect(status?.failure).toBeUndefined()
      expect(status).toMatchObject({ cursor: status?.total })
      expect(pending).toEqual([])
      // Only the replay agent ran, once, and the programs a preset points its adapter at were the fakes.
      expect(marks).toEqual([])
      // One process per run of the agent the transcript holds; a test that started more found something it did not expect.
      expect(status!.starts.map(start => start.at)).toEqual(starts(transcript))
      for (const start of status!.starts) {
        // pi gets Latch's permission extension, written into the process's own temporary directory.
        expect(start.argv).toEqual(
          fixture.harness === 'pi'
            ? ['-e', expect.stringMatching(/\/latch-permission\.ts$/u), '--mode', 'rpc']
            : fixture.harness === 'dsh'
              ? ['--patch', expect.stringMatching(/\/latch-permission\.patch\.json$/u)]
              : [],
        )
        const value = start.env.CODEX_PATH
        if (value !== null) expect(value.startsWith(`${bin}/`)).toBe(true)
      }
      if (fixture.harness === 'codex') expect(status!.starts[0]!.env.CODEX_PATH).toBe(join(bin, 'codex'))
      SCENARIOS[fixture.scenario]!(detail, transcript, listed)
    })
  }
})

describe('replaying a handshake', () => {
  /** A handshake as a recording writes it, with this answer to `initialize`, where the replay agent reads it. */
  async function handshake(answer: unknown, capabilities: Record<string, unknown> = {}): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'latch-replay-handshake-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const path = join(root, `${HANDSHAKE}.ndjson`)
    const clientCapabilities = {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { notices: {}, compaction: {}, configOptions: { boolean: {} } },
      subagents: {},
      plan: {},
      auth: { terminal: true },
      ...capabilities,
    }
    const params = { protocolVersion: 1, clientCapabilities, clientInfo: { name: 'latch', title: 'Latch', version: '<any>' } }
    await writeFile(
      path,
      formatTranscript({
        header: {
          type: 'transcript_start',
          harness: 'qwen',
          protocol: 'acp',
          version: 1,
          scenario: HANDSHAKE,
          source: 'hand-written',
          agent: { name: 'made up', version: '0.0.0' },
          basis: ['made up for this test; no agent said it'],
          steps: [{ step: 'probe' }],
        },
        entries: [
          { type: 'expect_outbound', frame: { kind: 'request', method: 'initialize', params } },
          { type: 'emit_inbound', frame: { kind: 'response', method: 'initialize', result: answer } },
        ],
      }),
    )
    return path
  }
  const ANSWER = {
    protocolVersion: 1,
    agentInfo: { name: 'Made Up', title: 'Made Up Agent', version: '3.1.4' },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: true, embeddedContext: true },
      sessionCapabilities: { list: {}, resume: {}, additionalDirectories: {} },
      mcpCapabilities: { http: true, sse: false },
      auth: { logout: {} },
    },
    authMethods: [
      { id: 'key', name: 'Use an API key', description: 'Set `MADE_UP_KEY`', _meta: { hint: 'env' } },
      { id: 'web', name: 'Sign in on the web', type: 'terminal', args: ['login'], env: {} },
    ],
  }

  it('runs the launch test against the transcript, opens no session, and reports what the answer says', async () => {
    const result = await expectHandshake(await handshake(ANSWER))
    expect(result).toMatchObject({
      status: 'ready',
      agent: { name: 'Made Up', version: '3.1.4' },
      capabilities: { images: true, embeddedContext: true, resume: true, load: true, additionalDirectories: true },
      authMethods: [{ name: 'Use an API key', description: 'Set `MADE_UP_KEY`' }, { name: 'Sign in on the web' }],
    })
  })

  it('names what the schema could not read of an answer, which the launch test then reports as absent', async () => {
    // A shape of its own for what ACP defines as booleans, and a login method with no name.
    const capabilities = { ...ANSWER.agentCapabilities, promptCapabilities: { image: 'png,jpeg' } }
    const replayed = await replayHandshake(
      await handshake({ ...ANSWER, agentCapabilities: capabilities, authMethods: [{ id: 'web' }] }),
      cleanups,
    )
    expect(replayed.status?.failure).toBeUndefined()
    expect(replayed.lost).toEqual(['agentCapabilities.promptCapabilities', 'authMethods'])
    expect(replayed.result).toMatchObject({ status: 'ready', capabilities: { images: false, load: true }, authMethods: [] })
  })

  it('reports the launch test as failed where the transcript expects another request than Latch sends', async () => {
    const replayed = await replayHandshake(await handshake(ANSWER, { terminal: true }), cleanups)
    expect(replayed.status?.failure).toMatchObject({ detail: 'unexpected frame from the client', cursor: 0 })
    expect(replayed.result.status).toBe('failed')
  })

  it('accepts an ACP v2 initialize answer directly and reports an unsupported protocol version as failed', async () => {
    const v2 = await expectHandshake(
      await handshake({
        protocolVersion: 2,
        info: { name: 'Made Up v2', version: '2.0.0' },
        capabilities: {
          session: { prompt: { image: true, embeddedContext: true }, additionalDirectories: {} },
        },
        authMethods: [{ id: 'web', name: 'Sign in on the web' }],
      }),
    )
    expect(v2).toMatchObject({
      status: 'ready',
      agent: { name: 'Made Up v2', version: '2.0.0' },
      capabilities: { images: true, embeddedContext: true, resume: true, load: false, additionalDirectories: true },
      authMethods: [{ name: 'Sign in on the web' }],
    })

    const replayed = await replayHandshake(await handshake({ ...ANSWER, protocolVersion: 3 }), cleanups)
    expect(replayed.status?.failure).toBeUndefined()
    expect(replayed.result).toMatchObject({ status: 'failed', capabilities: { images: false, load: false }, authMethods: [] })
  })

  it('refuses to play a launch test as a session, and a session as a launch test', async () => {
    await expect(replayTranscript(await handshake(ANSWER), cleanups)).rejects.toThrow(/has a launch test/u)
    const session = replayFixtures().find(item => item.harness === 'qwen' && item.scenario === 'simple')!
    await expect(replayHandshake(session.path, cleanups)).rejects.toThrow(/need a session/u)
  })
})

describe('what an agent reports about its model service', () => {
  // Shaped like the keys `redactSecrets` knows; none is real.
  const KEY = `sk-proj-${'A1b2C3d4'.repeat(4)}`
  const GATEWAY = `lmg1.${'x'.repeat(43)}`

  /** A copy of a hand-written transcript with some of its frames changed, written where the replay agent reads it. */
  async function variant(scenario: string, change: (entry: ReplayEntry) => ReplayEntry[]): Promise<string> {
    const fixture = replayFixtures().find(item => item.harness === 'codex' && !item.line && item.scenario === scenario)!
    const lines = readFileSync(fixture.path, 'utf8').trim().split('\n')
    const [header, ...entries] = lines.map(line => JSON.parse(line) as ReplayEntry)
    const root = await mkdtemp(join(tmpdir(), 'latch-replay-variant-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const path = join(root, `${scenario}.ndjson`)
    await writeFile(path, `${[header, ...entries.flatMap(change)].map(entry => JSON.stringify(entry)).join('\n')}\n`)
    return path
  }
  const update = (entry: ReplayEntry): Record<string, unknown> | undefined =>
    entry.type === 'emit_inbound' && entry.frame.method === 'session/update'
      ? (entry.frame.params as { update: Record<string, unknown> }).update
      : undefined
  const texts = (detail: DriverTaskDetail) => detail.messages.map(message => message.text).join('\n')

  it('masks keys in a notice and in a failed compaction', async () => {
    let compactions = 0
    const path = await variant('compaction', entry => {
      if (entry.type !== 'emit_inbound' || update(entry)?.sessionUpdate !== 'compaction_update' || ++compactions !== 2) return [entry]
      const notice = structuredClone(entry)
      ;(notice.frame.params as { update: unknown }).update = {
        sessionUpdate: 'notice',
        severity: 'error',
        title: `service said ${KEY}`,
        description: `token ${GATEWAY}`,
      }
      const failed = structuredClone(entry)
      Object.assign((failed.frame.params as { update: Record<string, unknown> }).update, {
        status: 'failed',
        error: `401 Incorrect API key provided: ${KEY}`,
        summary: [{ type: 'text', text: `retry with ${KEY}` }],
      })
      return [notice, failed]
    })
    const { detail, marks } = await replayTranscript(path, cleanups)
    expect(marks).toEqual([])
    const shown = texts(detail)
    expect(shown).toContain('Codex 报告错误：service said [redacted]')
    expect(shown).toContain('Codex 压缩上下文失败：401 Incorrect API key provided: [redacted]')
    expect(shown).not.toContain(KEY)
    expect(shown).not.toContain(GATEWAY)
  })

  it('masks keys in an error the agent answers a prompt with', async () => {
    const path = await variant('simple', entry =>
      entry.type === 'emit_inbound' && entry.frame.kind === 'response' && entry.frame.method === 'session/prompt'
        ? [{ ...entry, frame: { kind: 'response', method: 'session/prompt', error: { code: -32603, message: `upstream 401: ${KEY}` } } }]
        : [entry],
    )
    const { detail, marks } = await replayTranscript(path, cleanups)
    expect(marks).toEqual([])
    expect(detail.summary.status).toBe('failed')
    expect(texts(detail)).toContain('upstream 401: [redacted]')
    expect(JSON.stringify(detail)).not.toContain(KEY)
  })
})
