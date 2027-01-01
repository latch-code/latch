import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setKnownSecrets } from '@latch-code/core/node-kit'
import { GENERATIVE_UI_FENCE_HINT } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { createAcpAgentPlugin, forgetCommandLookups, setCommandSearch, type AgentRecord } from '../src/index.ts'
import { authFacts } from '../src/auth.ts'
import { harnessLogin, loginTerminalScript, setLoginPrograms } from '../src/login.ts'
import { launchHash, selectProfile } from '../src/permission.ts'
import { agentEnvironment } from '../src/environment.ts'
import { ConnectionClosed, type ExitInfo } from '../src/wires/process.ts'
import { RpcError } from '../src/protocol.ts'
import { CursorWire, cursorRunnerArgs, setCursorSdkModule } from '../src/wires/cursor.ts'
import { activate, fakePrograms, openBridge } from './helpers/replay.ts'

const FAKE_SDK = resolve(import.meta.dirname, 'fixtures/fake-cursor-sdk.mjs')
/** Built here so the file holds no key-shaped literal. */
const KEY = ['key', 'f'.repeat(48)].join('_')

const cleanups: Array<() => Promise<void> | void> = []
beforeEach(() => setCursorSdkModule(FAKE_SDK))
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  setCursorSdkModule(undefined)
  setCommandSearch(undefined)
  setLoginPrograms(undefined)
  forgetCommandLookups()
})

async function scratch(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-cursor-sdk-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

async function calls(log: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(log, 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

interface Opened {
  wire: CursorWire
  updates: Array<Record<string, unknown>>
  exits: ExitInfo[]
  log: string
  root: string
  tmp: string
}

async function openWire(key: string | null = KEY, extra: Record<string, string> = {}): Promise<Opened> {
  const root = await scratch()
  const tmp = join(root, 'tmp')
  await mkdir(tmp, { mode: 0o700 })
  const log = join(root, 'calls.jsonl')
  const updates: Array<Record<string, unknown>> = []
  const exits: ExitInfo[] = []
  const wire = CursorWire.spawn(
    {
      command: '/nonexistent/cursor-agent',
      args: ['acp'],
      cwd: root,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: root,
        TMPDIR: tmp,
        FAKE_CURSOR_LOG: log,
        ...(key === null ? {} : { CURSOR_API_KEY: key }),
        ...extra,
      },
      maxLineBytes: 4 * 1024 * 1024,
      redact: text => text.split(KEY).join('[redacted]'),
    },
    {
      request: () => Promise.reject(new Error('the runner sends no requests')),
      notification: (_method, params) => void updates.push((params as { update: Record<string, unknown> }).update),
      exit: info => void exits.push(info),
    },
  )
  cleanups.push(() => wire.stop('kill', 0).then(() => undefined))
  return { wire, updates, exits, log, root, tmp }
}

async function session(opened: Opened): Promise<string> {
  await opened.wire.request('initialize', { protocolVersion: 1 }, 10_000)
  const answer = (await opened.wire.request('session/new', { cwd: opened.root, mcpServers: [] }, 10_000)) as { sessionId: string }
  return answer.sessionId
}

describe('Cursor through its official SDK', () => {
  it('opens a session in the strictest mode, with the key handed to every call and the store in the session folder', async () => {
    const opened = await openWire()
    await opened.wire.request('initialize', { protocolVersion: 1 }, 10_000)
    const answer = (await opened.wire.request('session/new', { cwd: opened.root, mcpServers: [] }, 10_000)) as {
      sessionId: string
      configOptions: Array<{ id: string; currentValue: string; options: Array<{ value: string; name: string }> }>
    }
    expect(answer.sessionId).toBe('agent-1')
    const model = answer.configOptions.find(option => option.id === 'model')!
    expect(model.currentValue).toBe('composer-2?thinking=high')
    // A variant that runs only in Max Mode says so once, whether or not Cursor's own name does.
    expect(model.options.map(({ value, name }) => [value, name])).toEqual([
      ['composer-2?thinking=high', 'Composer 2 High'],
      ['composer-2', 'Composer 2'],
      ['composer-2?context=1m', 'Composer 2 1M · Max Mode'],
      ['composer-2?context=2m', 'Composer 2 2M (Max Mode)'],
      ['gpt-5', 'GPT-5'],
    ])
    const mode = answer.configOptions.find(option => option.id === 'mode')!
    expect(mode.currentValue).toBe('read-only')
    expect(mode.options.map(option => option.value)).toEqual(['read-only', 'sandbox', 'full'])
    const made = await calls(opened.log)
    expect(made.find(call => call.call === 'models')).toEqual({ call: 'models', apiKey: KEY })
    expect(made.find(call => call.call === 'create')).toMatchObject({
      apiKey: KEY,
      model: { id: 'composer-2', params: [{ id: 'thinking', value: 'high' }] },
      tools: ['read', 'grep', 'glob', 'ls'],
      mcpServers: null,
      settingSources: ['project'],
      sandbox: false,
      store: join(opened.tmp, 'cursor-sdk-store'),
    })
  })

  it('allows the next turn while billing is unavailable and discards stale costs from the previous turn', async () => {
    const opened = await openWire(KEY, { FAKE_CURSOR_USAGE_HOLD: '1' })
    const sessionId = await session(opened)
    const prompt = () => opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'whole' }] })
    const first = vi.fn()
    void prompt().then(first, first)
    await vi.waitFor(
      () =>
        expect(first).toHaveBeenCalledWith(
          expect.objectContaining({
            stopReason: 'end_turn',
            usage: expect.objectContaining({ inputTokens: 10 }),
          }),
        ),
      { timeout: 1500 },
    )
    expect(opened.updates.some(update => update.cost)).toBe(false)
    await prompt()
    await vi.waitFor(() =>
      expect(opened.updates.filter(update => update.cost)).toEqual([
        { sessionUpdate: 'usage_update', cost: { amount: 0.025, currency: 'USD' } },
      ]),
    )
  })

  it('streams text, thinking and tool calls, and ends the turn with its tokens and the billed cost', async () => {
    const opened = await openWire()
    const sessionId = await session(opened)
    const result = await opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hi' }] })
    expect(result).toEqual({
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2, cachedWriteTokens: 1, thoughtTokens: 3 },
    })
    const kinds = opened.updates.map(update => update.sessionUpdate)
    expect(kinds).toEqual([
      'agent_thought_chunk',
      'agent_message_chunk',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
      'tool_call',
      'tool_call_update',
      'agent_message_chunk',
      'usage_update',
    ])
    const text = opened.updates
      .filter(update => update.sessionUpdate === 'agent_message_chunk')
      .map(update => (update.content as { text: string }).text)
    // The whole message the stream also carries is not added to the deltas.
    expect(text.join('')).toBe('HelloDone')
    expect(opened.updates[3]).toMatchObject({
      toolCallId: 'call-1',
      name: 'read',
      kind: 'read',
      status: 'in_progress',
      title: 'read README.md',
    })
    expect(opened.updates[4]).toMatchObject({ toolCallId: 'call-1', status: 'completed' })
    expect(opened.updates[5]).toMatchObject({ toolCallId: 'call-2', kind: 'execute', title: 'shell false' })
    expect(opened.updates[6]).toMatchObject({
      toolCallId: 'call-2',
      status: 'failed',
      exitCode: 1,
      content: [{ type: 'content', content: { type: 'text', text: 'first line\nsecond line\nerror message\n' } }],
    })
    // A tool call between them starts a new reply.
    expect(opened.updates[2]!.messageId).not.toBe(opened.updates[7]!.messageId)
    expect(opened.updates.at(-1)).toEqual({ sessionUpdate: 'usage_update', cost: { amount: 0.025, currency: 'USD' } })
  })

  it('keeps quiet success, stderr after long stdout and an SDK spawn error distinct', async () => {
    const opaque = 'cursor-shell-opaque-fixture'
    setKnownSecrets('cursor-shell-test', [opaque])
    cleanups.push(() => setKnownSecrets('cursor-shell-test', []))
    const opened = await openWire(KEY, { FAKE_CURSOR_PRINTED: opaque })
    const sessionId = await session(opened)
    await opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'shell-output' }] })
    expect(opened.updates[0]).toMatchObject({ toolCallId: 'quiet', status: 'completed', exitCode: 0 })
    expect(opened.updates[0]).not.toHaveProperty('content')
    expect(opened.updates[1]).toMatchObject({
      toolCallId: 'verbose',
      status: 'failed',
      exitCode: 3,
      content: [{ content: { text: expect.stringMatching(/^o{16384}\n…（中间省略 \d+ 个字符）…\no+\nlast error \[redacted\]\n$/u) } }],
    })
    expect(opened.updates[2]).toMatchObject({
      toolCallId: 'spawn-error',
      status: 'failed',
      content: [{ content: { text: 'Failed to spawn command [redacted]' } }],
    })
    expect(opened.updates[2]).not.toHaveProperty('exitCode')
  })

  it('keeps final messages and tool results when other channels use deltas and never attributes ambiguous output', async () => {
    const opened = await openWire()
    const sessionId = await session(opened)
    await opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'mixed-streams' }] })
    expect(JSON.stringify(opened.updates)).not.toContain(KEY)
    expect(JSON.stringify(opened.updates)).not.toContain('ambiguous')
    expect(opened.updates.filter(row => row.toolCallId === 'one')).toMatchObject([
      { status: 'in_progress' },
      { status: 'in_progress', content: [{ content: { text: '[redacted]\n' } }] },
      { status: 'completed', exitCode: 0 },
    ])
    expect(opened.updates.find(row => row.toolCallId === 'edit-1')?.content).toEqual([
      { type: 'diff', path: 'x.txt', oldText: 'first', newText: 'last' },
    ])
    expect(opened.updates.filter(row => row.sessionUpdate === 'agent_message_chunk')).toMatchObject([{ content: { text: 'Done' } }])
  })

  it('advertises native summarization only when provided, and pairs its progress and fallback', async () => {
    const opened = await openWire(KEY, { FAKE_CURSOR_SUMMARY: '1' })
    const sessionId = await session(opened)
    expect(opened.updates[0]).toMatchObject({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'summarize' }] })
    const send = (text: string) => opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
    await expect(send('/summarize now')).rejects.toThrow('不接受参数')
    await expect(send('/summarize')).resolves.toMatchObject({ stopReason: 'end_turn' })
    const rows = opened.updates.filter(row => row.sessionUpdate === 'compaction_update')
    expect(rows).toMatchObject([{ status: 'in_progress' }, { status: 'completed', summary: [{ text: expect.stringContaining('精简') }] }])
    expect(rows[0].compactionId).toEqual(rows[1].compactionId)
    expect((await calls(opened.log)).some(call => call.call === 'send')).toBe(false)
  })

  it('takes whole messages only when the SDK streamed no deltas', async () => {
    const opened = await openWire()
    const sessionId = await session(opened)
    await opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'whole' }] })
    expect(opened.updates.filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content)).toEqual([
      { type: 'text', text: 'Whole reply' },
    ])
  })

  it("reopens the same agent with the mode's tools and sandbox, and has no mode that asks", async () => {
    const opened = await openWire()
    const sessionId = await session(opened)
    const answer = (await opened.wire.request('session/set_config_option', { sessionId, configId: 'mode', value: 'sandbox' }, 10_000)) as {
      configOptions: Array<{ id: string; currentValue: string }>
    }
    expect(answer.configOptions.find(option => option.id === 'mode')!.currentValue).toBe('sandbox')
    expect((await calls(opened.log)).filter(call => call.call === 'resume')).toEqual([
      expect.objectContaining({ agentId: 'agent-1', apiKey: KEY, tools: null, sandbox: true, settingSources: ['project'] }),
    ])
    await opened.wire.request('session/set_config_option', { sessionId, configId: 'model', value: 'gpt-5' }, 10_000)
    await opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'whole' }] })
    expect((await calls(opened.log)).find(call => call.call === 'send')).toMatchObject({ model: { id: 'gpt-5' } })
    // ACP Cursor's 「先问你」 has no counterpart here: refused, never stood in for by a wider mode.
    const refused = opened.wire.request('session/set_config_option', { sessionId, configId: 'mode', value: 'agent' }, 10_000)
    await expect(refused).rejects.toBeInstanceOf(AppError)
    await expect(refused).rejects.toMatchObject({ status: 409, code: 'permission-ask-unavailable' })
  })

  it('stays on the mode it had when the SDK refuses the sandbox', async () => {
    const opened = await openWire(KEY, { FAKE_CURSOR_NO_SANDBOX: '1' })
    const sessionId = await session(opened)
    await expect(
      opened.wire.request('session/set_config_option', { sessionId, configId: 'mode', value: 'sandbox' }, 10_000),
    ).rejects.toMatchObject({ message: 'Sandboxing is not supported on this host' })
    const resumed = (await calls(opened.log)).filter(call => call.call === 'resume')
    expect(resumed.map(call => call.sandbox)).toEqual([true, false])
    expect(resumed[1]).toMatchObject({ tools: ['read', 'grep', 'glob', 'ls'] })
    await expect(opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'whole' }] })).resolves.toMatchObject({
      stopReason: 'end_turn',
    })
  })

  it('resumes an agent by its ID and gives the mode again, and says when Cursor no longer has it', async () => {
    const opened = await openWire()
    await opened.wire.request('initialize', { protocolVersion: 1 }, 10_000)
    const answer = (await opened.wire.request('session/resume', { sessionId: 'agent-7', cwd: opened.root, mcpServers: [] }, 10_000)) as {
      sessionId: string
    }
    expect(answer.sessionId).toBe('agent-7')
    expect((await calls(opened.log)).find(call => call.call === 'resume')).toMatchObject({
      agentId: 'agent-7',
      tools: ['read', 'grep', 'glob', 'ls'],
    })
    const other = await openWire()
    await other.wire.request('initialize', { protocolVersion: 1 }, 10_000)
    await expect(
      other.wire.request('session/resume', { sessionId: 'gone', cwd: other.root, mcpServers: [] }, 10_000),
    ).rejects.toMatchObject({
      message: 'Session not found',
    })
  })

  it('confirms a cancel only once the SDK reports the run cancelled', async () => {
    const opened = await openWire()
    const sessionId = await session(opened)
    const turn = opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'slow' }] })
    await expect.poll(() => opened.updates.some(update => update.sessionUpdate === 'agent_message_chunk')).toBe(true)
    let settled = false
    void turn.then(() => (settled = true))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(settled).toBe(false)
    opened.wire.notify('session/cancel', { sessionId })
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
    expect((await calls(opened.log)).some(call => call.call === 'cancel')).toBe(true)
  })

  it('keeps a stop that arrives before the SDK has started the run, and cancels the run once it has', async () => {
    const opened = await openWire()
    const sessionId = await session(opened)
    const turn = opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'late' }] })
    await expect.poll(async () => (await calls(opened.log)).some(call => call.call === 'send')).toBe(true)
    opened.wire.notify('session/cancel', { sessionId })
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
    expect((await calls(opened.log)).some(call => call.call === 'cancel')).toBe(true)
  })

  it('adds text to a running turn through the SDK', async () => {
    const opened = await openWire()
    const sessionId = await session(opened)
    const turn = opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'slow' }] })
    await expect.poll(() => opened.updates.length).toBeGreaterThan(0)
    await expect(
      opened.wire.request('_session/steering', { sessionId, prompt: [{ type: 'text', text: 'also this' }] }, 10_000),
    ).resolves.toEqual({
      outcome: 'injected',
    })
    opened.wire.notify('session/cancel', { sessionId })
    await turn
    expect((await calls(opened.log)).find(call => call.call === 'steer')).toEqual({ call: 'steer', text: 'also this' })
  })

  it('fails a turn the SDK failed, with the key masked out of its words', async () => {
    const opened = await openWire()
    const sessionId = await session(opened)
    const failed = opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'fail' }] })
    await expect(failed).rejects.toBeInstanceOf(RpcError)
    const error = (await failed.catch((reason: unknown) => reason)) as Error
    expect(error.message).toContain('Unauthorized key [redacted]')
    expect(error.message).not.toContain(KEY)
  })

  it('reports the runner exiting during a turn', async () => {
    const opened = await openWire()
    const sessionId = await session(opened)
    await expect(opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'crash' }] })).rejects.toBeInstanceOf(
      ConnectionClosed,
    )
    expect(opened.exits).toHaveLength(1)
    expect(opened.exits[0]!.code).toBe(7)
    expect(opened.wire.stderrTail()).not.toContain(KEY)
  })

  it('keeps the key out of the arguments, and out of the environment the agent and its tools see', async () => {
    expect(cursorRunnerArgs().join(' ')).not.toContain(KEY)
    expect(cursorRunnerArgs()[0]).toBe('--disable-sigusr1')
    const opened = await openWire()
    const sessionId = await session(opened)
    await opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'env' }] })
    const said = opened.updates.find(update => update.sessionUpdate === 'agent_message_chunk')!.content as { text: string }
    const seen = JSON.parse(said.text) as { names: string[]; key: string | null }
    expect(seen.key).toBeNull()
    expect(seen.names).not.toContain('CURSOR_API_KEY')
    expect(seen.names).toContain('CURSOR_DATA_DIR')
  })

  it('refuses to start without a key, without loading the SDK', async () => {
    const opened = await openWire(null)
    await expect(opened.wire.request('initialize', { protocolVersion: 1 }, 10_000)).rejects.toMatchObject({ code: 'cursor-key-missing' })
    expect(await calls(opened.log)).toEqual([])
  })

  it('omits MCP servers and reports mcpDisabled in read-only and sandbox, enabling them only in full', async () => {
    const opened = await openWire()
    await opened.wire.request('initialize', { protocolVersion: 1 }, 10_000)
    const { sessionId } = (await opened.wire.request(
      'session/new',
      {
        cwd: opened.root,
        mcpServers: [{ name: 'latch-skills', command: '/bin/true', args: [], env: [] }],
      },
      10_000,
    )) as { sessionId: string }
    expect(opened.wire.mcpDisabled).toBe(true)
    expect((await calls(opened.log)).find(call => call.call === 'create')).toMatchObject({ mcpServers: null })

    await opened.wire.request('session/set_config_option', { sessionId, configId: 'mode', value: 'sandbox' }, 10_000)
    expect(opened.wire.mcpDisabled).toBe(true)
    expect((await calls(opened.log)).filter(call => call.call === 'resume').at(-1)).toMatchObject({
      sandbox: true,
      mcpServers: null,
    })

    await opened.wire.request('session/set_config_option', { sessionId, configId: 'mode', value: 'full' }, 10_000)
    expect(opened.wire.mcpDisabled).toBe(false)
    expect((await calls(opened.log)).filter(call => call.call === 'resume').at(-1)).toMatchObject({
      sandbox: false,
      mcpServers: ['latch-skills'],
    })
  })

  it('recovers from AgentBusyError and stale persisted active runs by retrying once with local.force', async () => {
    const dir = await scratch()
    const sdkPath = join(dir, 'busy-sdk.mjs')
    await writeFile(
      sdkPath,
      `
import { appendFileSync } from 'node:fs'
const LOG = process.env.FAKE_CURSOR_LOG
const log = entry => { if (LOG) appendFileSync(LOG, JSON.stringify(entry) + '\\n') }
export class JsonlLocalAgentStore { constructor(root) { this.root = root } }
class BusyRun {
  constructor(id, text, onDelta) { this.id = id; this.text = text; this.onDelta = onDelta }
  async *stream() { this.onDelta?.({ update: { type: 'text-delta', text: 'recovered:' + this.text } }) }
  async wait() { return { id: this.id, status: 'finished' } }
  async cancel() {}
}
class BusyAgent {
  constructor(agentId) { this.agentId = agentId; this.attempt = 0 }
  async send(message, options) {
    const text = typeof message === 'string' ? message : message.text
    const force = Boolean(options?.local?.force)
    log({ call: 'send', agentId: this.agentId, text, force, model: options?.model })
    if (!force && text === 'busy-error') {
      const error = new Error('Agent is busy')
      error.name = 'AgentBusyError'
      throw error
    }
    if (!force && text === 'stale-active') {
      const error = new Error('Agent ' + this.agentId + ' already has active run')
      error.name = 'UnknownAgentError'
      throw error
    }
    return new BusyRun('run-' + (++this.attempt), text, options?.onDelta)
  }
  async getUsage() { return {} }
  close() {}
  async [Symbol.asyncDispose]() {}
}
export const Agent = {
  async create() { return new BusyAgent('agent-busy') },
  async resume(agentId) { return new BusyAgent(agentId) },
}
export const Cursor = { models: { async list() { return [{ id: 'gpt-5', displayName: 'GPT-5' }] } } }
`,
    )
    setCursorSdkModule(sdkPath)
    const opened = await openWire()
    await opened.wire.request('initialize', { protocolVersion: 1 }, 10_000)
    const { sessionId } = (await opened.wire.request(
      'session/resume',
      { sessionId: 'agent-crashed', cwd: opened.root, mcpServers: [] },
      10_000,
    )) as { sessionId: string }

    await expect(opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'busy-error' }] })).resolves.toEqual({
      stopReason: 'end_turn',
    })
    await expect(opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'stale-active' }] })).resolves.toEqual({
      stopReason: 'end_turn',
    })

    const sends = (await calls(opened.log)).filter(call => call.call === 'send')
    expect(sends).toEqual([
      expect.objectContaining({ agentId: 'agent-crashed', text: 'busy-error', force: false }),
      expect.objectContaining({ agentId: 'agent-crashed', text: 'busy-error', force: true }),
      expect.objectContaining({ agentId: 'agent-crashed', text: 'stale-active', force: false }),
      expect.objectContaining({ agentId: 'agent-crashed', text: 'stale-active', force: true }),
    ])
    const chunks = opened.updates
      .filter(update => update.sessionUpdate === 'agent_message_chunk')
      .map(update => (update.content as { text: string }).text)
    expect(chunks).toEqual(['recovered:busy-error', 'recovered:stale-active'])
  })

  it('cancels an in-flight send cleanly when shutting down while sending', async () => {
    const dir = await scratch()
    const sdkPath = join(dir, 'shutdown-sending-sdk.mjs')
    await writeFile(
      sdkPath,
      `
import { appendFileSync } from 'node:fs'
const LOG = process.env.FAKE_CURSOR_LOG
const log = entry => { if (LOG) appendFileSync(LOG, JSON.stringify(entry) + '\\n') }
export class JsonlLocalAgentStore { constructor(root) { this.root = root } }
class DelayedRun {
  constructor() { this.id = 'run-1' }
  async *stream() {}
  async wait() { return { id: this.id, status: 'cancelled' } }
  async cancel() { log({ call: 'cancel', runId: this.id }) }
}
class DelayedAgent {
  constructor() {
    this.agentId = 'agent-1'
    this.closing = new Promise(resolve => (this.beginClosing = resolve))
  }
  // Answers only once the runner is shutting down, so the send is in flight then however late the stop comes.
  async send() {
    log({ call: 'send-start' })
    await this.closing
    return new DelayedRun()
  }
  async getUsage() { return {} }
  close() {}
  async [Symbol.asyncDispose]() {
    this.beginClosing()
    await new Promise(resolve => setTimeout(resolve, 150))
    log({ call: 'dispose' })
  }
}
export const Agent = { async create() { return new DelayedAgent() }, async resume() { return new DelayedAgent() } }
export const Cursor = { models: { async list() { return [{ id: 'gpt-5', displayName: 'GPT-5' }] } } }
`,
    )
    setCursorSdkModule(sdkPath)
    const opened = await openWire()
    const sessionId = await session(opened)
    const turn = opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'slow-send' }] })
    await expect.poll(async () => (await calls(opened.log)).some(call => call.call === 'send-start')).toBe(true)
    const exit = await opened.wire.stop('stop', 2_000)
    await expect(turn).resolves.toEqual({ stopReason: 'cancelled' })
    expect(exit.code).toBe(0)
    expect((await calls(opened.log)).some(call => call.call === 'cancel')).toBe(true)
  })

  it('resets active run cleanly when a deferred cancelSoon throws', async () => {
    const dir = await scratch()
    const sdkPath = join(dir, 'cancel-throw-sdk.mjs')
    await writeFile(
      sdkPath,
      `
import { appendFileSync } from 'node:fs'
const LOG = process.env.FAKE_CURSOR_LOG
const log = entry => { if (LOG) appendFileSync(LOG, JSON.stringify(entry) + '\\n') }
export class JsonlLocalAgentStore { constructor(root) { this.root = root } }
class CancelRun {
  constructor(id, failCancel, onDelta) { this.id = id; this.failCancel = failCancel; this.onDelta = onDelta }
  async *stream() { this.onDelta?.({ update: { type: 'text-delta', text: 'ok-' + this.id } }) }
  async wait() { return { id: this.id, status: 'finished' } }
  async cancel() {
    log({ call: 'cancel', runId: this.id })
    if (this.failCancel) throw new Error('cancel boom')
  }
}
class CancelAgent {
  constructor() { this.agentId = 'agent-1'; this.n = 0 }
  async send(message, options) {
    const text = typeof message === 'string' ? message : message.text
    log({ call: 'send', text })
    if (text === 'first') await new Promise(resolve => setTimeout(resolve, 150))
    return new CancelRun('run-' + (++this.n), text === 'first', options?.onDelta)
  }
  async getUsage() { return {} }
  close() {}
  async [Symbol.asyncDispose]() {}
}
export const Agent = { async create() { return new CancelAgent() }, async resume() { return new CancelAgent() } }
export const Cursor = { models: { async list() { return [{ id: 'gpt-5', displayName: 'GPT-5' }] } } }
`,
    )
    setCursorSdkModule(sdkPath)
    const opened = await openWire()
    const sessionId = await session(opened)
    const first = opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] })
    await expect.poll(async () => (await calls(opened.log)).some(call => call.call === 'send' && call.text === 'first')).toBe(true)
    opened.wire.notify('session/cancel', { sessionId })
    await expect(first).rejects.toMatchObject({ message: 'cancel boom' })

    // Neither configure nor a follow-up prompt is wedged with "A turn is running".
    await expect(
      opened.wire.request('session/set_config_option', { sessionId, configId: 'model', value: 'gpt-5' }, 10_000),
    ).resolves.toMatchObject({ configOptions: expect.any(Array) })
    await expect(opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'second' }] })).resolves.toEqual({
      stopReason: 'end_turn',
    })
  })

  it('normalizes real SDK mcp tools, preserves task subagent payloads, detects non-shell errors, and preserves causal text/tool order', async () => {
    const secret = 'cursor-non-shell-secret-fixture'
    setKnownSecrets('cursor-non-shell-test', [secret])
    cleanups.push(() => setKnownSecrets('cursor-non-shell-test', []))
    const dir = await scratch()
    const sdkPath = join(dir, 'real-shape-sdk.mjs')
    const uiDoc = { version: 1, kind: 'widget', title: 'Status', summary: 'All green', html: '<p>ok</p>' }
    await writeFile(
      sdkPath,
      `
export class JsonlLocalAgentStore { constructor(root) { this.root = root } }
const SECRET = ${JSON.stringify(secret)}
const UI_DOC = ${JSON.stringify(uiDoc)}
const UPDATES = [
  { type: 'text-delta', text: 'Before ' },
  {
    type: 'tool-call-started',
    callId: 'mcp-ui',
    modelCallId: 'm1',
    toolCall: { type: 'mcp', args: { providerIdentifier: 'latch-skills', toolName: 'render_ui', args: UI_DOC } },
  },
  {
    type: 'tool-call-completed',
    callId: 'mcp-ui',
    modelCallId: 'm1',
    toolCall: {
      type: 'mcp',
      args: { providerIdentifier: 'latch-skills', toolName: 'render_ui', args: UI_DOC },
      result: { status: 'success', value: { isError: false, content: [{ text: { text: 'rendered' } }] } },
    },
  },
  {
    type: 'tool-call-started',
    callId: 'mcp-bare',
    modelCallId: 'm1',
    toolCall: { type: 'mcp', args: { toolName: 'render_ui', args: UI_DOC } },
  },
  {
    type: 'tool-call-completed',
    callId: 'mcp-bare',
    modelCallId: 'm1',
    toolCall: {
      type: 'mcp',
      args: { toolName: 'render_ui', args: UI_DOC },
      result: { status: 'success', value: { isError: true, content: [{ text: { text: 'MCP failed ' + SECRET } }] } },
    },
  },
  {
    type: 'tool-call-started',
    callId: 'mcp-browser',
    modelCallId: 'm1',
    toolCall: { type: 'mcp', args: { providerIdentifier: 'latch-browser', toolName: 'browser_open', args: { url: 'https://example.com' } } },
  },
  {
    type: 'tool-call-completed',
    callId: 'mcp-browser',
    modelCallId: 'm1',
    toolCall: {
      type: 'mcp',
      args: { providerIdentifier: 'latch-browser', toolName: 'browser_open', args: { url: 'https://example.com' } },
      result: { status: 'success', value: { isError: false, content: [{ text: { text: 'opened' } }] } },
    },
  },
  {
    type: 'tool-call-started',
    callId: 'edit-fail',
    modelCallId: 'm1',
    toolCall: { type: 'edit', args: { path: 'a.ts' } },
  },
  {
    type: 'tool-call-completed',
    callId: 'edit-fail',
    modelCallId: 'm1',
    toolCall: { type: 'edit', args: { path: 'a.ts' }, result: { status: 'error', error: { message: 'Patch failed ' + SECRET } } },
  },
  {
    type: 'tool-call-started',
    callId: 'task-1',
    modelCallId: 'm1',
    toolCall: {
      type: 'task',
      args: { description: 'Inspect wires', prompt: 'Audit cursor wire', subagentType: { kind: 'explore', name: 'Explorer' }, model: 'gpt-5' },
    },
  },
  {
    type: 'tool-call-completed',
    callId: 'task-1',
    modelCallId: 'm1',
    toolCall: {
      type: 'task',
      args: { description: 'Inspect wires', prompt: 'Audit cursor wire', subagentType: { kind: 'explore', name: 'Explorer' }, model: 'gpt-5' },
      result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified' } },
    },
  },
  { type: 'text-delta', text: 'After' },
]
class RealShapeRun {
  constructor(onDelta) {
    this.id = 'run-real-1'
    this.onDelta = onDelta
    this.queue = []
    this.ready = (async () => {
      for (const update of UPDATES) {
        await this.onDelta?.({ update })
        if (update.type === 'text-delta') {
          this.queue.push({ type: 'assistant', agent_id: 'agent-1', run_id: this.id, message: { role: 'assistant', content: [{ type: 'text', text: update.text }] } })
        } else {
          this.queue.push({
            type: 'tool_call',
            agent_id: 'agent-1',
            run_id: this.id,
            call_id: update.callId,
            name: update.toolCall.type,
            status: update.type === 'tool-call-completed' ? 'completed' : 'running',
            args: update.toolCall.args,
            ...(update.toolCall.result !== undefined ? { result: update.toolCall.result } : {}),
          })
        }
      }
    })()
  }
  async *stream() {
    // Simulate real SDK async persistence lag behind synchronous onDelta.
    await this.ready
    await new Promise(resolve => setTimeout(resolve, 40))
    for (const msg of this.queue) yield msg
  }
  async wait() { return { id: this.id, status: 'finished' } }
  async cancel() {}
}
class RealShapeAgent {
  constructor() { this.agentId = 'agent-1' }
  async send(_msg, options) { return new RealShapeRun(options?.onDelta) }
  async getUsage() { return {} }
  close() {}
  async [Symbol.asyncDispose]() {}
}
export const Agent = { async create() { return new RealShapeAgent() }, async resume() { return new RealShapeAgent() } }
export const Cursor = { models: { async list() { return [{ id: 'gpt-5', displayName: 'GPT-5' }] } } }
`,
    )
    setCursorSdkModule(sdkPath)
    const opened = await openWire()
    const sessionId = await session(opened)
    await expect(opened.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })).resolves.toEqual({
      stopReason: 'end_turn',
    })

    // Exact causal order: Before -> 5 tool pairs -> After, with zero duplicates from delayed stream().
    expect(opened.updates.map(update => update.sessionUpdate)).toEqual([
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
      'tool_call',
      'tool_call_update',
      'tool_call',
      'tool_call_update',
      'tool_call',
      'tool_call_update',
      'tool_call',
      'tool_call_update',
      'agent_message_chunk',
    ])
    expect(opened.updates[0]).toMatchObject({ content: { type: 'text', text: 'Before ' } })
    expect(opened.updates.at(-1)).toMatchObject({ content: { type: 'text', text: 'After' } })
    expect(opened.updates[0]!.messageId).not.toBe(opened.updates.at(-1)!.messageId)

    expect(opened.updates[1]).toMatchObject({
      toolCallId: 'mcp-ui',
      name: 'latch-skills.render_ui',
      title: 'latch-skills.render_ui',
      rawInput: uiDoc,
    })
    expect(opened.updates[2]).toMatchObject({ toolCallId: 'mcp-ui', status: 'completed' })

    expect(opened.updates[3]).toMatchObject({
      toolCallId: 'mcp-bare',
      name: 'render_ui',
      title: 'render_ui',
      rawInput: uiDoc,
    })
    expect(opened.updates[4]).toMatchObject({
      toolCallId: 'mcp-bare',
      status: 'failed',
      content: [{ content: { text: 'MCP failed [redacted]' } }],
    })

    expect(opened.updates[5]).toMatchObject({
      toolCallId: 'mcp-browser',
      name: 'latch-browser.browser_open',
      title: 'latch-browser.browser_open',
      rawInput: { url: 'https://example.com' },
    })

    expect(opened.updates[8]).toMatchObject({
      toolCallId: 'edit-fail',
      status: 'failed',
      content: [{ content: { text: 'Patch failed [redacted]' } }],
    })

    expect(opened.updates[9]).toMatchObject({
      toolCallId: 'task-1',
      name: 'task',
      rawInput: {
        description: 'Inspect wires',
        prompt: 'Audit cursor wire',
        subagentType: { kind: 'explore', name: 'Explorer' },
        model: 'gpt-5',
      },
    })
  })

  it('calls steer onResult synchronously before post-steer text in the same chunk and starts a new assistant messageId', async () => {
    const dir = await scratch()
    const sdkPath = join(dir, 'steer-order-sdk.mjs')
    await writeFile(
      sdkPath,
      `
export class JsonlLocalAgentStore { constructor(root) { this.root = root } }
class SteerRun {
  constructor(onDelta) {
    this.id = 'run-steer'
    this.onDelta = onDelta
    this.done = new Promise(resolve => { this.finish = resolve })
  }
  async *stream() {
    this.onDelta?.({ update: { type: 'text-delta', text: 'Before steer' } })
    await this.done
  }
  async steer(_text) {
    // Cork stdout until both the steer result and the immediately following post-steer text are buffered, so the parent
    // wire receives both JSON lines in a single read chunk.
    process.stdout.cork()
    Promise.resolve()
      .then(() => {})
      .then(() => {})
      .then(() => {
        this.onDelta?.({ update: { type: 'text-delta', text: 'After steer' } })
        process.stdout.uncork()
        this.finish()
      })
    return 'complete_delivered'
  }
  async wait() { await this.done; return { id: this.id, status: 'finished' } }
  async cancel() { this.finish() }
}
class SteerAgent {
  constructor() { this.agentId = 'agent-steer' }
  async send(_msg, options) { return new SteerRun(options?.onDelta) }
  async getUsage() { return {} }
  close() {}
  async [Symbol.asyncDispose]() {}
}
export const Agent = { async create() { return new SteerAgent() }, async resume() { return new SteerAgent() } }
export const Cursor = { models: { async list() { return [{ id: 'gpt-5', displayName: 'GPT-5' }] } } }
`,
    )
    setCursorSdkModule(sdkPath)
    const root = await scratch()
    const tmp = join(root, 'tmp')
    await mkdir(tmp, { mode: 0o700 })
    const timeline: string[] = []
    const updates: Array<Record<string, unknown>> = []
    const wire = CursorWire.spawn(
      {
        command: '/nonexistent/cursor-agent',
        args: ['acp'],
        cwd: root,
        env: { PATH: process.env.PATH ?? '', HOME: root, TMPDIR: tmp, CURSOR_API_KEY: KEY },
        maxLineBytes: 4 * 1024 * 1024,
        redact: text => text.split(KEY).join('[redacted]'),
      },
      {
        request: () => Promise.reject(new Error('no requests')),
        notification: (_method, params) => {
          const update = (params as { update: Record<string, unknown> }).update
          updates.push(update)
          if (update.sessionUpdate === 'agent_message_chunk') timeline.push(`chunk:${(update.content as { text: string }).text}`)
        },
        exit: () => {},
      },
    )
    cleanups.push(() => wire.stop('kill', 0).then(() => undefined))
    await wire.request('initialize', { protocolVersion: 1 }, 10_000)
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 10_000)) as { sessionId: string }

    const turn = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'go' }] })
    await expect.poll(() => timeline.includes('chunk:Before steer')).toBe(true)

    const steerResult = await wire.request(
      '_session/steering',
      { sessionId, prompt: [{ type: 'text', text: 'change course' }] },
      10_000,
      undefined,
      result => {
        timeline.push(`onResult:${(result as { outcome?: string }).outcome}`)
      },
    )
    expect(steerResult).toEqual({ outcome: 'injected' })
    await expect(turn).resolves.toEqual({ stopReason: 'end_turn' })
    expect(timeline).toEqual(['chunk:Before steer', 'onResult:injected', 'chunk:After steer'])
    const chunks = updates.filter(update => update.sessionUpdate === 'agent_message_chunk')
    expect(chunks).toHaveLength(2)
    expect(chunks[0]!.messageId).not.toBe(chunks[1]!.messageId)
  })
})

describe('choosing the Cursor route', () => {
  const definition = (env: Record<string, string>): AgentRecord => ({
    id: 'cursor',
    name: 'Cursor',
    presetId: 'cursor',
    command: 'cursor-agent',
    args: ['acp'],
    env,
    enabled: true,
  })

  it('takes the SDK only with a key and a runner, and keeps cursor-agent acp otherwise', async () => {
    expect(selectProfile(definition({ CURSOR_API_KEY: KEY })).profile?.wire).toBe('cursor')
    expect(selectProfile(definition({ CURSOR_API_KEY: ' ' })).profile?.wire).toBeUndefined()
    expect(selectProfile(definition({})).profile?.permission.expectedMode).toBe('agent')
    const sdk = await activate(createAcpAgentPlugin(definition({ CURSOR_API_KEY: KEY })), cleanups)
    const acp = await activate(createAcpAgentPlugin(definition({})), cleanups)
    expect(sdk.extensionSupport?.reports).toEqual([])
    expect(acp.extensionSupport?.reports).toContain('commands')
  })

  it('keeps the SDK key instructions separate from the legacy CLI login, including advertised methods', async () => {
    const root = await scratch()
    const bin = join(root, 'bin')
    const marks = join(root, 'marks')
    await mkdir(bin)
    await mkdir(marks)
    await fakePrograms(bin, marks)
    setCommandSearch(() => [bin])
    const path = join(bin, 'cursor-agent')
    setLoginPrograms(command => (command === 'cursor-agent' ? path : undefined))
    const sdk = definition({ CURSOR_API_KEY: KEY })
    const legacy = definition({})
    const method = { id: 'legacy', name: 'Legacy sign-in', args: ['login'], env: {} }
    for (const record of [sdk, legacy]) authFacts(record, true).learn(path, [method], true)
    expect(harnessLogin(sdk)).toEqual({ note: expect.stringContaining('CURSOR_API_KEY') })
    expect(loginTerminalScript(sdk)).toBeUndefined()
    expect(loginTerminalScript(sdk, 'legacy')).toBeUndefined()
    expect(harnessLogin(legacy)).toMatchObject({ methods: [expect.objectContaining({ id: 'legacy' })], logout: true })
    expect(loginTerminalScript(legacy)).toContain(`'${path}' 'login'`)
    expect(loginTerminalScript(legacy, 'legacy')).toContain(`'${path}' 'acp' 'login'`)
    expect(await readdir(marks)).toEqual([])
  })

  it('passes the runner no Host variable', async () => {
    const root = await scratch()
    const profile = selectProfile(definition({ CURSOR_API_KEY: KEY })).profile!
    const env = agentEnvironment({
      resolvedCommand: process.execPath,
      profile: profile.permission,
      definitionEnv: { CURSOR_API_KEY: KEY },
      sessionTmpDir: root,
      hostEnv: { HOME: root, PATH: '/usr/bin', LATCH_DATA_DIR: root, NODE_OPTIONS: '--inspect', npm_config_x: '1', SECRET_HOST: 'x' },
      shellEnv: {},
    })
    expect(Object.keys(env).filter(name => /^(?:LATCH_|NODE_OPTIONS|npm_|SECRET_HOST)/u.test(name))).toEqual([])
    expect(env.CURSOR_API_KEY).toBe(KEY)
  })

  it('can explicitly rebuild a missing Cursor SDK session from text on the same account without submitting the refused input', async () => {
    const root = await scratch()
    const bin = join(root, 'bin'),
      marks = join(root, 'marks'),
      workspace = join(root, 'workspace')
    for (const dir of [marks, workspace, join(root, 'tmp')]) await mkdir(dir, { mode: 0o700 })
    await fakePrograms(bin, marks)
    setCommandSearch(() => [bin])
    const gone = join(root, 'missing')
    const log = join(root, 'calls.jsonl')
    const record = definition({ CURSOR_API_KEY: KEY, FAKE_CURSOR_LOG: log, FAKE_CURSOR_GONE_FILE: gone })
    const driver = await activate(
      createAcpAgentPlugin(record, { stopGraceMs: 300, requestTimeoutMs: 5000, restartDelayMs: 0, log: () => {} }),
      cleanups,
    )
    const open = () => openBridge(driver, { dataDir: join(root, 'data'), workspace, tmpRoot: join(root, 'tmp') }, cleanups)
    const bridge = await open()
    const preview = await bridge.launchPreview!({ cwd: workspace })
    const { sessionId } = await bridge.createTask({
      cwd: workspace,
      prompt: 'hi',
      requestId: 'first',
      expectedLaunchHash: preview.launchHash,
    })
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 10000 }).toBe('idle')
    await bridge.close()
    await writeFile(gone, 'gone')
    const again = await open()
    await expect(again.prompt(sessionId, 'refused', 'second')).rejects.toMatchObject({ code: 'harness-session-lost' })
    expect(driver.capabilities?.models?.accountSwitch).not.toBe(true)
    expect(driver.capabilities?.models?.textRecovery).toBe(true)
    const model = (await again.detail(sessionId)).config?.find(item => item.category === 'model')
    if (!model) throw new Error('missing model')
    const account = { id: record.id, sameStore: false, reseed: true as const, seed: 'Original answer as text' }
    await expect(again.setConfig!(sessionId, model.id, model.currentValue, { account: { ...account, id: 'other' } })).rejects.toMatchObject(
      { code: 'account-switch-unsupported' },
    )
    await again.setConfig!(sessionId, model.id, model.currentValue, { account })
    expect((await calls(log)).filter(item => item.call === 'send')).toHaveLength(1)
    await again.prompt(sessionId, 'continue', 'third')
    await expect.poll(async () => (await again.detail(sessionId)).summary.status, { timeout: 10000 }).toBe('idle')
    const sent = (await calls(log)).filter(item => item.call === 'send')
    expect(sent).toHaveLength(2)
    expect(sent[1]?.text).toContain(account.seed)
    expect(sent[1]?.text).toContain('continue')
    expect(sent[1]?.text).not.toContain('refused')
    expect((await again.detail(sessionId)).permission?.expectedMode).toBe('read-only')
  })

  it('runs a session on the runner, never cursor-agent, and refuses a mode that would have to ask', async () => {
    const root = await scratch()
    const bin = join(root, 'bin')
    const marks = join(root, 'marks')
    await mkdir(marks)
    await fakePrograms(bin, marks)
    setCommandSearch(() => [bin])
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    const tmpRoot = join(root, 'run-tmp')
    await mkdir(tmpRoot, { mode: 0o700 })
    const log = join(root, 'calls.jsonl')
    const record = definition({ CURSOR_API_KEY: KEY, FAKE_CURSOR_LOG: log })
    const driver = await activate(
      createAcpAgentPlugin(record, { stopGraceMs: 300, requestTimeoutMs: 5_000, restartDelayMs: 0, log: () => {} }),
      cleanups,
    )
    expect(driver.permission).toMatchObject({ approvals: 'none' })
    const bridge = await openBridge(driver, { dataDir: join(root, 'data'), workspace, tmpRoot }, cleanups)
    await expect(bridge.logout!()).rejects.toMatchObject({ code: 'logout-unsupported' })
    expect(await calls(log)).toEqual([])
    const preview = await bridge.launchPreview!({ cwd: workspace })
    expect(preview.command).toBe(process.execPath)
    expect(preview.args).toEqual(cursorRunnerArgs())
    expect(preview.launchHash).toBe(
      launchHash({
        resolvedCommand: join(bin, 'cursor-agent'),
        args: record.args,
        definitionEnv: record.env,
        presetId: 'cursor',
        profileVersion: 2,
      }),
    )
    expect(JSON.stringify(preview)).not.toContain(KEY)
    await expect(
      bridge.createTask({ prompt: 'hi', requestId: 'asks', cwd: workspace, config: [{ configId: 'mode', value: 'agent' }] }),
    ).rejects.toMatchObject({ status: 409, code: 'permission-ask-unavailable' })
    const { sessionId } = await bridge.createTask({ prompt: 'hi', requestId: 'first', cwd: workspace, generativeUi: true })
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 10_000 }).toBe('idle')
    const detail = await bridge.detail(sessionId)
    expect(detail.permission).toMatchObject({ approvals: 'none', expectedMode: 'read-only' })
    expect(JSON.stringify(detail)).not.toContain(KEY)
    expect(JSON.stringify(detail)).toContain('HelloDone'.slice(0, 3))
    expect(await readdir(marks)).toEqual([])
    expect((await calls(log)).find(call => call.call === 'create')).toMatchObject({ apiKey: KEY, tools: ['read', 'grep', 'glob', 'ls'] })

    expect((await calls(log)).find(call => call.call === 'send')?.text).toBe(GENERATIVE_UI_FENCE_HINT + '\n\nhi')
    // The session's model and mode outlive its process: a new one resumes the agent and sets both again.
    await bridge.setConfig!(sessionId, 'model', 'gpt-5')
    await bridge.setConfig!(sessionId, 'mode', 'sandbox')
    await bridge.close()
    const again = await openBridge(driver, { dataDir: join(root, 'data'), workspace, tmpRoot }, cleanups)
    await again.prompt(sessionId, 'whole', 'second')
    await expect.poll(async () => (await again.detail(sessionId)).summary.status, { timeout: 10_000 }).toBe('idle')
    const made = await calls(log)
    const resumed = made.filter(call => call.call === 'resume').at(-1)
    expect(resumed).toMatchObject({ agentId: 'agent-1', apiKey: KEY })
    expect(made.filter(call => call.call === 'send').at(-1)).toMatchObject({
      text: expect.stringContaining('whole'),
      model: { id: 'gpt-5' },
    })
    expect(made.filter(call => call.call === 'send').at(-1)?.text).toBe(GENERATIVE_UI_FENCE_HINT + '\n\nwhole')
    expect((await again.detail(sessionId)).permission).toMatchObject({ expectedMode: 'sandbox' })
    expect(made.filter(call => call.call === 'resume').at(-1)).toMatchObject({ sandbox: true, mcpServers: null })

    // Switching to full enables MCP again and stops injecting the Markdown Generative UI fallback.
    await again.setConfig!(sessionId, 'mode', 'full')
    await again.prompt(sessionId, 'whole', 'third')
    await expect.poll(async () => (await again.detail(sessionId)).summary.status, { timeout: 10_000 }).toBe('idle')
    const afterFull = await calls(log)
    expect(afterFull.filter(call => call.call === 'resume').at(-1)).toMatchObject({ sandbox: false })
    expect(afterFull.filter(call => call.call === 'send').at(-1)?.text).toBe('whole')

    // A live runner owns just one session. Starting over cannot reuse that agent or resend a turn.
    await again.prompt(sessionId, 'fresh', 'fourth', { freshContext: true })
    await expect.poll(async () => (await again.detail(sessionId)).summary.status, { timeout: 10_000 }).toBe('idle')
    await again.prompt(sessionId, 'fresh', 'fourth', { freshContext: true })
    const restarted = await calls(log)
    expect(restarted.filter(call => call.call === 'create')).toHaveLength(2)
    expect(restarted.filter(call => call.call === 'send' && call.text === 'fresh')).toHaveLength(1)
    expect((await again.detail(sessionId)).messages.filter(row => row.freshContext).map(row => row.text)).toEqual(['fresh'])
  })

  it('extracts render_ui documents, coalesces task subagents, and splits steered bubbles end-to-end through the runtime', async () => {
    const root = await scratch()
    const bin = join(root, 'bin')
    const marks = join(root, 'marks')
    await mkdir(marks)
    await fakePrograms(bin, marks)
    setCommandSearch(() => [bin])
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    const tmpRoot = join(root, 'run-tmp')
    await mkdir(tmpRoot, { mode: 0o700 })
    const sdkPath = join(root, 'runtime-e2e-sdk.mjs')
    const uiDoc = { version: 1, kind: 'widget', title: 'Report', summary: 'One card', html: '<p>ready</p>' }
    await writeFile(
      sdkPath,
      `
export class JsonlLocalAgentStore { constructor(root) { this.root = root } }
const UI_DOC = ${JSON.stringify(uiDoc)}
class E2eRun {
  constructor(text, onDelta) {
    this.id = 'run-e2e'
    this.text = text
    this.onDelta = onDelta
    this.done = new Promise(resolve => { this.finish = resolve })
  }
  async *stream() {
    if (this.text.includes('tools')) {
      this.onDelta?.({ update: { type: 'tool-call-started', callId: 'c-ui', modelCallId: 'm1', toolCall: { type: 'mcp', args: { providerIdentifier: 'latch-skills', toolName: 'render_ui', args: UI_DOC } } } })
      this.onDelta?.({ update: { type: 'tool-call-completed', callId: 'c-ui', modelCallId: 'm1', toolCall: { type: 'mcp', args: { providerIdentifier: 'latch-skills', toolName: 'render_ui', args: UI_DOC }, result: { status: 'success', value: { isError: false, content: [{ text: { text: 'ok' } }] } } } } })
      this.onDelta?.({ update: { type: 'tool-call-started', callId: 'c-task', modelCallId: 'm1', toolCall: { type: 'task', args: { description: 'Review diff', prompt: 'Check P1 fixes', subagentType: { kind: 'review', name: 'Reviewer' } } } } })
      this.onDelta?.({ update: { type: 'tool-call-delta', callId: 'c-task', modelCallId: 'm1', taskUpdate:{type:'text-delta',text:'Checking the diff'} } })
      this.onDelta?.({ update: { type: 'tool-call-delta', callId: 'c-task', modelCallId: 'm1', taskUpdate:{type:'tool-call-completed',callId:'n1',toolCall:{type:'read',args:{path:'review.txt'},result:'ok'}} } })
      this.onDelta?.({ update: { type: 'tool-call-delta', callId: 'other', modelCallId: 'm1', taskUpdate:{type:'text-delta',text:'unrelated'} } })
      this.onDelta?.({ update: { type: 'tool-call-completed', callId: 'c-task', modelCallId: 'm1', toolCall: { type: 'task', args: { description: 'Review diff', prompt: 'Check P1 fixes', subagentType: { kind: 'review', name: 'Reviewer' } }, result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified' } } } } })
      return
    }
    this.onDelta?.({ update: { type: 'text-delta', text: 'Pre-steer reply' } })
    await this.done
  }
  async steer(_text) {
    process.stdout.cork()
    Promise.resolve()
      .then(() => {})
      .then(() => {})
      .then(() => {
        this.onDelta?.({ update: { type: 'text-delta', text: 'Post-steer reply' } })
        process.stdout.uncork()
        this.finish()
      })
    return 'complete_delivered'
  }
  async wait() { if (!this.text.includes('tools')) await this.done; return { id: this.id, status: 'finished' } }
  async cancel() { this.finish() }
}
class E2eAgent {
  constructor() { this.agentId = 'agent-e2e' }
  async send(message, options) {
    const text = typeof message === 'string' ? message : message.text
    return new E2eRun(text, options?.onDelta)
  }
  async getUsage() { return {} }
  close() {}
  async [Symbol.asyncDispose]() {}
}
export const Agent = { async create() { return new E2eAgent() }, async resume() { return new E2eAgent() } }
export const Cursor = { models: { async list() { return [{ id: 'gpt-5', displayName: 'GPT-5' }] } } }
`,
    )
    setCursorSdkModule(sdkPath)
    const driver = await activate(
      createAcpAgentPlugin(definition({ CURSOR_API_KEY: KEY }), {
        stopGraceMs: 300,
        requestTimeoutMs: 5_000,
        restartDelayMs: 0,
        log: () => {},
      }),
      cleanups,
    )
    const bridge = await openBridge(driver, { dataDir: join(root, 'data'), workspace, tmpRoot }, cleanups)
    const { sessionId } = await bridge.createTask({ prompt: 'tools', requestId: 'req-tools', cwd: workspace })
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 10_000 }).toBe('idle')
    const detail = await bridge.detail(sessionId)
    const uiMessage = detail.messages.find(message => message.role === 'tool' && message.toolName === 'latch-skills.render_ui')
    expect(uiMessage?.tool?.ui).toEqual({
      version: 1,
      kind: 'widget',
      title: 'Report',
      summary: 'One card',
      html: '<p>ready</p>',
    })
    const subagentMessage = detail.messages.find(message => message.subagent !== undefined)
    expect(subagentMessage?.subagent).toMatchObject({
      role: 'Reviewer',
      description: 'Review diff',
      prompt: 'Check P1 fixes',
      status: 'done',
      observability: 'streamed',
    })
    expect(JSON.stringify(subagentMessage?.subagent?.steps)).toContain('Checking the diff')
    expect(JSON.stringify(subagentMessage?.subagent?.steps)).toContain('review.txt')
    expect(JSON.stringify(detail)).not.toContain('unrelated')

    // Mid-turn steer places the steered user bubble strictly between pre-steer and post-steer assistant messages.
    await bridge.prompt(sessionId, 'steer-me', 'req-steer-turn')
    await expect
      .poll(
        async () => {
          const current = await bridge.detail(sessionId)
          return current.steer === true && current.liveText === 'Pre-steer reply'
        },
        { timeout: 10_000 },
      )
      .toBe(true)
    await expect(bridge.steer!(sessionId, 'steer input', 'req-steer-msg')).resolves.toBe('injected')
    await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { timeout: 10_000 }).toBe('idle')
    const afterSteer = await bridge.detail(sessionId)
    const tail = afterSteer.messages.slice(-3).map(message => ({ role: message.role, text: message.text, steered: message.steered }))
    expect(tail).toEqual([
      { role: 'assistant', text: 'Pre-steer reply', steered: undefined },
      { role: 'user', text: 'steer input', steered: true },
      { role: 'assistant', text: 'Post-steer reply', steered: undefined },
    ])
  })
})
