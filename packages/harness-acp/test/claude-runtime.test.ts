// The Claude Agent SDK wire under the real runtime, with a fake `query()` in place of the SDK: no `claude`, no model.
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DriverTaskDetail } from '@latch-code/protocol'
import { LADDER_MODE } from '@latch-code/protocol'
import type { Bridge, HarnessDriver, HarnessHostOptions, HarnessPlugin, ModelGateway, ModelRoute } from '@latch-code/sdk'
import {
  createAcpAgentPlugin,
  forgetCommandLookups,
  resolveCommand,
  setCommandSearch,
  setLoginPrograms,
  type AcpAgentOptions,
  type AgentRecord,
} from '../src/index.ts'
import { claudeStoreAvailable } from '../src/claude-store.ts'
import { createAcpStore } from '../src/store.ts'
import { setClaudeQuery, type ClaudeQuery, type ClaudeSpawnOptions } from '../src/wires/claude.ts'
import { groupAlive } from '../src/wires/process.ts'
import { answer, claudeFixture, line, prompt, uuidOf, type ClaudeFixture } from './helpers/claude-store.ts'
import { commitAll } from './helpers/stored.ts'

const FAST: AcpAgentOptions = { cancelGraceMs: 2_000, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, log: () => {} }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  setClaudeQuery(undefined)
  setCommandSearch(undefined)
  setLoginPrograms(undefined)
  forgetCommandLookups()
})
let requests = 0
const rid = () => `claude-${++requests}`

const MODELS = [
  { value: 'default', displayName: 'Default', resolvedModel: 'claude-x', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
]

/** What a turn of the fake does with the prompt it was given, as `claude` would answer it. */
type Script = (query: ScriptedQuery, prompt: Record<string, unknown>) => Promise<void>

class ScriptedQuery implements ClaudeQuery {
  private queue: unknown[] = []
  private waiting?: (result: IteratorResult<unknown>) => void
  private done = false
  readonly calls: Array<[string, ...unknown[]]> = []
  readonly prompts: Array<Record<string, unknown>> = []
  context: unknown = { totalTokens: 10, maxTokens: 1000, model: 'claude-x' }
  constructor(
    readonly options: Record<string, unknown>,
    prompt: AsyncIterable<unknown>,
    script: Script,
    private readonly commands: unknown[] = [],
  ) {
    void (async () => {
      for await (const item of prompt) {
        this.calls.push(['prompt'])
        this.prompts.push(item as Record<string, unknown>)
        await script(this, item as Record<string, unknown>)
      }
    })()
  }
  send(message: unknown): void {
    if (this.waiting) {
      const next = this.waiting
      this.waiting = undefined
      next({ value: message, done: false })
    } else this.queue.push(message)
  }
  reply(prompt: Record<string, unknown>, text: string): void {
    this.send({ type: 'assistant', parent_tool_use_id: null, message: { id: `m-${rid()}`, content: [{ type: 'text', text }] } })
    this.send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      user_message_uuid: prompt.uuid,
      usage: { input_tokens: 1, output_tokens: 1 },
    })
  }
  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: () =>
        this.queue.length
          ? Promise.resolve({ value: this.queue.shift(), done: false })
          : this.done
            ? Promise.resolve({ value: undefined, done: true })
            : new Promise(resolve => (this.waiting = resolve)),
    }
  }
  async interrupt() {
    return {}
  }
  async setPermissionMode(mode: string) {
    this.calls.push(['setPermissionMode', mode])
  }
  async setModel(model?: string) {
    this.calls.push(['setModel', model])
  }
  async applyFlagSettings(settings: Record<string, unknown>) {
    this.calls.push(['applyFlagSettings', settings])
  }
  async initializationResult() {
    return { models: MODELS, commands: this.commands }
  }
  async supportedCommands() {
    return []
  }
  async getContextUsage() {
    return this.context
  }
  async stopTask() {}
  async backgroundTasks(id: string) {
    this.calls.push(['backgroundTasks', id])
    return true
  }
  close() {
    this.done = true
    this.waiting?.({ value: undefined, done: true })
  }
}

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
  cleanups.push(async () => {
    for (const dispose of disposers.reverse()) await dispose()
  })
  return drivers[0]!
}

/** A computer whose `claude` is a stub that only prints a version, and a runtime whose SDK is the script. */
async function computer(
  script: Script,
  host: Partial<HarnessHostOptions> = {},
  extra: { options?: AcpAgentOptions; accountDirectory?: string; commands?: unknown[] } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-claude-runtime-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  const main = join(root, 'main')
  for (const directory of [bin, main, join(root, 'data'), join(root, 'run-tmp')]) await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeFile(join(bin, 'claude'), `#!/bin/sh\nif [ "$1" = --version ]; then echo '2.1.327 (Claude Code)'; fi\n`)
  await chmod(join(bin, 'claude'), 0o755)
  setCommandSearch(() => [bin])
  setLoginPrograms(resolveCommand)
  forgetCommandLookups()
  const queries: ScriptedQuery[] = []
  setClaudeQuery(({ prompt, options }) => {
    const made = new ScriptedQuery(options, prompt, script, extra.commands)
    queries.push(made)
    return made
  })
  const record: AgentRecord = {
    id: 'claude',
    name: 'Claude Agent',
    presetId: 'claude-agent',
    command: 'claude',
    args: [],
    env: {},
    ...(extra.accountDirectory ? { accountDirectory: extra.accountDirectory } : {}),
    enabled: true,
  }
  const projects = [{ id: 'proj', folders: [{ id: 'main', path: main }] }]
  const drivers = new Map<boolean, HarnessDriver>()
  const driverFor = async (store: boolean) => {
    let made = drivers.get(store)
    if (!made) {
      made = await activate(createAcpAgentPlugin(record, { ...FAST, ...extra.options, ...(store ? { claudeStore: true } : {}) }))
      drivers.set(store, made)
    }
    return made
  }
  const driver = await driverFor(extra.options?.claudeStore === true)
  const open = async (store = extra.options?.claudeStore === true, listed: typeof projects = projects): Promise<Bridge> => {
    const bridge = (await driverFor(store)).create({
      projects: () => structuredClone(listed),
      ...host,
      dataDir: join(root, 'data'),
      workspaceRoot: main,
      tmpRoot: join(root, 'run-tmp'),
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
  return { main, open, queries, driver, dataDir: join(root, 'data') }
}

async function until(bridge: Bridge, id: string, predicate: (detail: DriverTaskDetail) => boolean): Promise<DriverTaskDetail> {
  await vi.waitFor(async () => expect(predicate(await bridge.detail(id))).toBe(true), { timeout: 8_000, interval: 10 })
  return bridge.detail(id)
}
const settled = (bridge: Bridge, id: string) =>
  until(bridge, id, detail => detail.summary.status !== 'running' && detail.summary.status !== 'waiting-approval')
const said = (detail: DriverTaskDetail) =>
  detail.messages
    .filter(message => message.role === 'assistant')
    .map(message => message.text)
    .join('\n')

async function steering() {
  const t = await computer(async () => {})
  const bridge = await t.open()
  const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
  const { sessionId } = await bridge.createTask({ prompt: 'first', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
  await vi.waitFor(() => expect(t.queries[0]?.prompts.length).toEqual(1), { timeout: 8_000 })
  const query = t.queries[0]
  const add = async (text: string) => {
    const requestId = rid()
    const count = query.prompts.length
    const send = () => bridge.steer!(sessionId, text, requestId)
    expect(await send()).toBe('injected')
    await vi.waitFor(() => expect(query.prompts.length).toEqual(count + 1))
    const row = (host = bridge) => host.detail(sessionId).then(detail => detail.messages.find(message => message.requestId === requestId))
    // Claude keeps it under the row's own ID.
    expect(await row()).toMatchObject({ id: query.prompts[count].uuid, steered: true, steerDelivery: 'pending' })
    return { send, row, id: String(query.prompts[count].uuid) }
  }
  return { t, bridge, query, sessionId, add }
}

describe('Claude’s own commands and turns under the runtime', () => {
  const NEXT = '5a1f0c9e-7b2d-4e63-8a94-3c5d6e7f8091'
  const COMMANDS = [
    { name: 'clear', aliases: ['reset', 'new'], builtin: true },
    { name: 'code-review', aliases: ['review'], builtin: true },
    { name: 'color', builtin: true },
    { name: 'heapdump', builtin: true },
    { name: 'permissions', description: 'Ours', source: 'project' },
    { name: 'deploy', description: 'Ours', source: 'project' },
  ]

  it('lists what Claude runs here, refuses the rest, and goes on in the session /clear leads to', async () => {
    const t = await computer(
      async (query, item) => {
        const text = (item.message as { content: Array<{ text: string }> }).content.at(-1)!.text
        if (text !== '/clear') return query.reply(item, `heard ${text}`)
        query.send({ type: 'conversation_reset', session_id: item.session_id })
        query.send({ type: 'result', subtype: 'success', session_id: NEXT, user_message_uuids: [item.uuid], local_command: 'clear' })
      },
      {},
      { commands: COMMANDS },
    )
    const bridge = await t.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const { sessionId } = await bridge.createTask({ prompt: 'first', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
    const first = await settled(bridge, sessionId)
    expect(first.commands).toEqual([
      { name: 'clear', aliases: ['reset', 'new'] },
      { name: 'code-review', aliases: ['review'] },
      { name: 'deploy', description: 'Ours', scope: 'project' },
    ])
    const query = t.queries[0]!
    for (const [text, why] of [
      ['/heapdump', 'secrets'],
      ['/permissions', 'mode'],
      ['/plan', 'terminal'],
      ['/review ultra', 'cloud'],
      ['/review main --comment', 'publish'],
    ])
      await expect(bridge.prompt(sessionId, text!, rid())).rejects.toMatchObject({ code: 'command-refused', details: { why } })
    expect(query.prompts).toHaveLength(1)

    await bridge.prompt(sessionId, '/review --fix ultra', rid())
    const refused = await settled(bridge, sessionId)
    expect(query.prompts).toHaveLength(1)
    expect(refused.messages.at(-1)!.text).toContain('/review ultra 会在云端运行并另行计费，没有发送。')

    await bridge.prompt(sessionId, '/clear', rid())
    const cleared = await settled(bridge, sessionId)
    expect(cleared.messages.findLast(message => message.role === 'user')).toMatchObject({ text: '/clear', freshContext: true })
    await bridge.prompt(sessionId, 'second', rid())
    expect(said(await settled(bridge, sessionId))).toContain('second')
    expect(query.prompts.at(-1)!.session_id).toBe(NEXT)

    // Once the process is gone, the session Claude went on in is the one resumed.
    await bridge.close()
    const again = await t.open()
    await again.prompt(sessionId, 'third', rid())
    await settled(again, sessionId)
    expect(t.queries.at(-1)!.options.resume).toBe(NEXT)
  })

  it('shows the turn Claude takes when its background work ends, and stops one nobody watches', async () => {
    const t = await computer(async (query, item) => {
      query.send({ type: 'system', subtype: 'init', session_id: item.session_id, user_message_uuids: [item.uuid] })
      query.reply(item, 'started')
    })
    const bridge = await t.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const begin = async (own: boolean) => {
      const { sessionId } = await bridge.createTask({
        prompt: 'build',
        requestId: rid(),
        cwd: t.main,
        expectedLaunchHash: launchHash,
        ...(own ? { ownTurns: true as const } : {}),
      })
      const { summary } = await settled(bridge, sessionId)
      const query = t.queries.at(-1)!
      const interrupt = vi.spyOn(query, 'interrupt')
      query.send({ type: 'system', subtype: 'task_notification', task_id: 't', status: 'completed' })
      query.send({ type: 'system', subtype: 'session_state_changed', state: 'running' })
      query.send({ type: 'system', subtype: 'init', session_id: query.prompts[0]!.session_id })
      query.send({ type: 'assistant', parent_tool_use_id: null, message: { id: rid(), content: [{ type: 'text', text: 'all green' }] } })
      return { sessionId, runId: summary.runId, query, interrupt }
    }
    const watched = await begin(true)
    await until(bridge, watched.sessionId, detail => detail.summary.status === 'running')
    watched.query.send({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } })
    const done = await until(
      bridge,
      watched.sessionId,
      detail => detail.summary.status === 'idle' && detail.summary.runId !== watched.runId,
    )
    expect(done.messages.find(message => message.ownTurn)).toMatchObject({ ownTurn: { cause: 'background' } })
    expect(said(done)).toContain('all green')
    expect(watched.interrupt).not.toHaveBeenCalled()

    const unwatched = await begin(false)
    await vi.waitFor(() => expect(unwatched.interrupt).toHaveBeenCalledTimes(1))
    unwatched.query.send({ type: 'result', subtype: 'error_during_execution', is_error: true })
    const detail = await bridge.detail(unwatched.sessionId)
    expect(detail.summary.runId).toBe(unwatched.runId)
    expect(said(detail)).not.toContain('all green')
  })
})

describe('the Claude Agent SDK wire under the runtime', () => {
  it('tracks each addition by its own UUID, persisting native refusal and ignoring unrelated output', async () => {
    const { t, bridge, query, sessionId, add } = await steering()
    const first = await add('first addition')
    const second = await add('second addition')
    query.send({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'old-step', content: [{ type: 'text', text: 'previous step' }] },
    })
    await until(bridge, sessionId, detail => detail.liveText === 'previous step')
    expect((await first.row())?.steerDelivery).toBe('pending')
    query.send({ type: 'command_lifecycle', uuid: first.id, phase: 'refused' })
    query.send({ type: 'result', subtype: 'success', user_message_uuids: [query.prompts[0].uuid, second.id] })
    expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
    expect((await first.row())?.steerDelivery).toBe('not-delivered')
    expect((await second.row())?.steerDelivery).toBe('consumed')
    await expect(first.send()).rejects.toMatchObject({ code: 'steer-failed' })
    expect(await second.send()).toBe('injected')
    expect(query.prompts).toHaveLength(3)
    await bridge.close()
    const reopened = await t.open()
    expect((await first.row(reopened))?.steerDelivery).toBe('not-delivered')
    expect((await second.row(reopened))?.steerDelivery).toBe('consumed')
  })

  it('does not settle an unstamped cycle which reports a queue, even if idle precedes the next cycle', async () => {
    const { bridge, query, sessionId, add } = await steering()
    const extra = await add('also this')
    query.send({ type: 'result', subtype: 'success', queued_turn_count: 1 })
    query.send({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    query.send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'next' } }, user_message_uuids: [extra.id] })
    await vi.waitFor(async () => expect((await extra.row())?.steerDelivery).toBe('consumed'))
    expect((await bridge.detail(sessionId)).summary.status).toBe('running')
    query.reply(query.prompts[1], 'answered the addition')
    expect(said(await settled(bridge, sessionId))).toContain('answered the addition')
  })

  it('offers to move the command an addition waits for, and only that', async () => {
    const { bridge, query, sessionId, add } = await steering()
    const call = (id: string, parent: string | null = null, name = 'Bash', input: object = { command: 'sleep 60' }) =>
      query.send({
        type: 'assistant',
        parent_tool_use_id: parent,
        message: { id: rid(), content: [{ type: 'tool_use', id, name, input }] },
      })
    const registered = (id: string, task_type = 'local_bash') =>
      query.send({ type: 'system', subtype: 'task_started', task_id: `task-${id}`, tool_use_id: id, task_type, is_backgrounded: false })
    const waits = (row: { steerWaitsFor?: string } | undefined) => row?.steerWaitsFor
    call('agent', null, 'Agent', { description: 'look', prompt: 'look around' })
    registered('agent', 'local_agent')
    call('nested', 'agent')
    registered('nested')
    call('own')
    const extra = await add('also this')
    await until(bridge, sessionId, detail => detail.messages.some(row => row.id === 'tool:1:own'))
    // Neither a subagent, nor a command of one, nor a command Claude cannot move yet.
    expect(waits(await extra.row())).toBeUndefined()
    expect(await bridge.moveToBackground!(sessionId, extra.id)).toBe(false)
    registered('own')
    await vi.waitFor(async () => expect(waits(await extra.row())).toBe('command'))
    const later = await add('and this')
    expect(waits(await later.row())).toBe('command')
    expect(await bridge.moveToBackground!(sessionId, 'another row')).toBe(false)
    expect(await bridge.moveToBackground!(sessionId, extra.id)).toBe(true)
    expect(query.calls.filter(([name]) => name === 'backgroundTasks')).toEqual([['backgroundTasks', 'own']])
    query.send({ type: 'system', subtype: 'task_updated', task_id: 'task-own', patch: { is_backgrounded: true } })
    await vi.waitFor(async () => expect(waits(await extra.row())).toBeUndefined())
    expect(await bridge.moveToBackground!(sessionId, extra.id)).toBe(false)
    // The next one ends by itself.
    call('next')
    registered('next')
    await vi.waitFor(async () => expect(waits(await extra.row())).toBe('command'))
    query.send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'next', content: 'done' }] } })
    await vi.waitFor(async () => expect(waits(await extra.row())).toBeUndefined())
  })

  it('takes the offer back once the addition was read, and with the turn', async () => {
    const { bridge, query, sessionId, add } = await steering()
    query.send({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'm', content: [{ type: 'tool_use', id: 'own', name: 'Bash', input: {} }] },
    })
    query.send({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-own',
      tool_use_id: 'own',
      task_type: 'local_bash',
      is_backgrounded: false,
    })
    const read = await add('read')
    const left = await add('left')
    await vi.waitFor(async () => expect(await left.row()).toMatchObject({ steerWaitsFor: 'command' }))
    query.send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'next' } }, user_message_uuids: [read.id] })
    await vi.waitFor(async () => expect((await read.row())?.steerDelivery).toBe('consumed'))
    expect(await read.row()).not.toHaveProperty('steerWaitsFor')
    // Nothing that is being stopped moves out of the stop's reach.
    let stopped!: (receipt: object) => void
    const interrupt = vi.spyOn(query, 'interrupt').mockReturnValue(new Promise<object>(resolve => (stopped = resolve)))
    const stop = bridge.cancel(sessionId)
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalled())
    expect(await bridge.moveToBackground!(sessionId, left.id)).toBe(false)
    expect(query.calls.some(([name]) => name === 'backgroundTasks')).toBe(false)
    stopped({ cancelled: [left.id], still_queued: [] })
    query.send({ type: 'result', subtype: 'success', user_message_uuid: query.prompts[0].uuid })
    await stop
    await settled(bridge, sessionId)
    expect(await left.row()).not.toHaveProperty('steerWaitsFor')
  })

  it('records an unconfirmed addition on idle without a matching UUID and never resends it', async () => {
    const { bridge, query, sessionId, add } = await steering()
    const extra = await add('maybe')
    query.send({ type: 'result', subtype: 'success' })
    query.send({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    await settled(bridge, sessionId)
    expect((await extra.row())?.steerDelivery).toBe('unknown')
    await expect(extra.send()).rejects.toMatchObject({ code: 'steer-unknown' })
    expect(query.prompts).toHaveLength(2)
  })

  it.each(['running', 'idle'] as const)('recovers a pending addition without treating it as read (stored status %s)', async status => {
    const { t, bridge, query, sessionId, add } = await steering()
    const extra = await add('check this too')
    query.reply(query.prompts[1], 'a reply')
    await settled(bridge, sessionId)
    await bridge.close()
    // Simulate losing the final delivery update at shutdown, independently of the last saved session status.
    const store = createAcpStore(t.dataDir)
    try {
      const state = await store.load()
      const task = state.tasks[sessionId]
      const steered = task.messages.findIndex(row => row.steered)
      task.messages[steered] = { ...task.messages[steered], steerDelivery: 'pending' }
      task.summary.status = status
      await commitAll(store, state)
    } finally {
      await store.close()
    }
    const restored = await t.open()
    const row = await extra.row(restored)
    expect(row?.steerDelivery).toBe('unknown')
    await expect(restored.steer!(sessionId, row!.text, row!.requestId!)).rejects.toMatchObject({ code: 'steer-unknown' })
    expect(t.queries).toHaveLength(1)
  })

  it.each([true, false])('cancels the native queue and fences survivors before settling (withdrawn %s)', async withdrawn => {
    const { bridge, query, sessionId, add } = await steering()
    const extra = await add('pending')
    const interrupt = vi
      .spyOn(query, 'interrupt')
      .mockResolvedValue(withdrawn ? { cancelled: [extra.id], still_queued: [] } : { still_queued: [extra.id] })
    const stop = bridge.cancel(sessionId)
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledWith({ cancelQueued: true }))
    if (withdrawn) query.send({ type: 'result', subtype: 'success', user_message_uuid: query.prompts[0].uuid })
    await stop
    const detail = await settled(bridge, sessionId)
    expect((await extra.row())?.steerDelivery).toBe(withdrawn ? 'not-delivered' : 'unknown')
    expect(detail.summary.status).toBe(withdrawn ? 'cancelled' : 'interrupted')
    if (!withdrawn) expect(detail.summary.runEnd?.reason).toBe('forced-stop')
  })
  it('retains only structured window measurements and explicit compaction boundaries across restart and clear', async () => {
    const hidden = '/private/report.md sk-proj-DO-NOT-FORWARD private transcript'
    let turn = 0
    const t = await computer(async (query, input) => {
      turn++
      if (turn === 1) {
        query.context = {
          totalTokens: 90,
          maxTokens: 1000,
          model: 'claude-x',
          categories: [
            { id: 'messages', name: hidden, tokens: 60, kind: 'used' },
            { id: 'messages', tokens: 60, kind: 'used' },
            { id: 'memory_files', tokens: 20, kind: 'used' },
            { id: 'autocompact_buffer', tokens: 100, kind: 'buffer' },
            { id: 'free_space', tokens: 810, kind: 'free' },
            { id: 'mcp_tools_deferred', tokens: 250, kind: 'deferred' },
            { id: hidden, tokens: 4, kind: 'used' },
            { tokens: 6, kind: 'used' },
            { id: 'not-yet-classified', tokens: 1000, kind: 'future' },
          ],
          memoryFiles: [{ path: hidden, type: hidden, tokens: 20 }],
          messageBreakdown: {
            toolCallTokens: 5,
            toolResultTokens: 25,
            assistantMessageTokens: 15,
            userMessageTokens: 15,
            attachmentTokens: -1,
            toolCallsByType: [{ name: hidden, callTokens: 5, resultTokens: 25 }],
          },
          apiUsage: { input_tokens: 120, output_tokens: 15, cache_read_input_tokens: 5, cache_creation_input_tokens: 10 },
        }
      } else if (turn === 2) {
        const boundary = {
          type: 'system',
          subtype: 'compact_boundary',
          uuid: uuidOf(9),
          compact_metadata: { trigger: 'auto', pre_tokens: 90, post_tokens: 10, duration_ms: 8, preserved_messages: [hidden] },
          summary: hidden,
        }
        query.send(boundary)
        query.send(boundary)
        query.context = { totalTokens: 10, maxTokens: 1000, model: 'claude-x' }
      }
      query.reply(input, 'ok')
    })
    const bridge = await t.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const { sessionId } = await bridge.createTask({ prompt: 'one', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
    const first = await settled(bridge, sessionId)
    expect(first.usageReport).toMatchObject({ contextUsed: 90, contextSize: 1000, contextSource: 'claude-sdk', contextEpoch: 0 })
    expect(first.usageReport?.breakdown).toEqual({
      measurement: 'full',
      categories: [
        { id: 'messages', tokens: 60, kind: 'used' },
        { id: 'memory_files', tokens: 20, kind: 'used' },
        { id: 'autocompact_buffer', tokens: 100, kind: 'buffer' },
        { id: 'free_space', tokens: 810, kind: 'free' },
        { id: 'mcp_tools_deferred', tokens: 250, kind: 'deferred' },
        { tokens: 10, kind: 'used' },
      ],
      messageBreakdown: { toolCalls: 5, toolResults: 25, assistantMessages: 15, userMessages: 15 },
      providerUsage: { inputTokens: 135, outputTokens: 15, cacheReadTokens: 5, cacheWriteTokens: 10 },
    })
    expect(JSON.stringify(first.usageReport)).not.toContain(hidden)
    expect(first.contextEvents).toBeUndefined()
    expect(first.messages[0]?.turn?.contextWindow).toMatchObject({ used: 90, source: 'claude-sdk', epoch: 0 })
    expect(first.messages[0]?.turn?.contextWindow?.breakdown).toEqual(first.usageReport?.breakdown)

    await bridge.prompt(sessionId, 'two', rid())
    const second = await settled(bridge, sessionId)
    const user = second.messages.findLast(message => message.role === 'user')
    expect(user?.turn?.contextWindow).toMatchObject({ used: 10, source: 'claude-sdk', epoch: 1 })
    expect(second.usageReport?.breakdown).toBeUndefined()
    expect(user?.turn?.contextWindow?.breakdown).toBeUndefined()
    expect(second.contextEvents).toEqual([
      {
        id: expect.stringMatching(/^[a-f\d]{64}$/u),
        at: expect.any(String),
        turnId: user?.id,
        source: 'claude-sdk',
        status: 'completed',
        trigger: 'auto',
        beforeTokens: 90,
        afterTokens: 10,
        durationMs: 8,
      },
    ])
    expect(JSON.stringify(second)).not.toContain(hidden)
    await bridge.close()

    const reopened = await t.open()
    const restored = await reopened.detail(sessionId)
    expect(restored.contextEvents).toEqual(second.contextEvents)
    expect(restored.messages[0]?.turn?.contextWindow?.breakdown).toEqual(first.usageReport?.breakdown)
    expect(restored.messages.find(message => message.id === user?.id)?.turn?.contextWindow).toEqual(user?.turn?.contextWindow)
    await reopened.prompt(sessionId, 'three', rid(), { freshContext: true })
    const cleared = await settled(reopened, sessionId)
    expect(cleared.contextEvents).toEqual(second.contextEvents)
    expect(cleared.messages.findLast(message => message.role === 'user')).toMatchObject({
      freshContext: true,
      turn: { contextWindow: { used: 10, source: 'claude-sdk', epoch: 2 } },
    })
    for (let i = 3; i <= 32; i++) {
      await reopened.prompt(sessionId, 'next', rid())
      await settled(reopened, sessionId)
    }
    const expired = (await reopened.detail(sessionId)).messages[0]?.turn?.contextWindow
    expect(expired).toMatchObject({ used: 90, source: 'claude-sdk', epoch: 0 })
    expect(expired?.breakdown).toBeUndefined()
  })

  it('puts a resumed session back in the mode Latch recorded for it before its next prompt', async () => {
    const t = await computer(async (query, prompt) => query.reply(prompt, 'ok'))
    let bridge = await t.open()
    const config = [{ configId: 'mode', value: 'acceptEdits' }]
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main, config })
    const { sessionId } = await bridge.createTask({ prompt: 'one', requestId: rid(), cwd: t.main, config, expectedLaunchHash: launchHash })
    expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
    expect(t.queries[0]!.calls.slice(0, 2)).toEqual([['setPermissionMode', 'acceptEdits'], ['prompt']])
    await bridge.close()
    bridge = await t.open()
    await bridge.prompt(sessionId, 'two', rid())
    const detail = await settled(bridge, sessionId)
    expect(detail.summary.status).toBe('idle')
    // A new `claude` resumed the same Claude session, in Claude's default, and Latch set its own mode again first.
    const resumed = t.queries[1]!
    expect(resumed.options.resume).toBe(t.queries[0]!.options.sessionId)
    expect(resumed.calls.slice(0, 2)).toEqual([['setPermissionMode', 'acceptEdits'], ['prompt']])
    expect(detail.config?.find(option => option.category === 'mode')?.currentValue).toBe('acceptEdits')
  })

  it('shows only the one-time choices of an ask, as for the adapter, and hands Claude what the person chose', async () => {
    let decided: unknown
    const t = await computer(async (query, prompt) => {
      const ask = query.options.canUseTool as (tool: string, input: unknown, context: unknown) => Promise<unknown>
      decided = await ask(
        'Bash',
        { command: 'npm test' },
        {
          signal: new AbortController().signal,
          toolUseID: 'toolu_1',
          suggestions: [
            { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings' },
          ],
        },
      )
      query.reply(prompt, 'done')
    })
    const bridge = await t.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const { sessionId } = await bridge.createTask({ prompt: 'run tests', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
    await until(bridge, sessionId, detail => detail.summary.status === 'waiting-approval')
    const [approval] = bridge.approvals()
    expect(approval!.options?.map(option => `${option.id}:${option.kind}`)).toEqual(['allow-once:allow_once', 'reject:reject_once'])
    await bridge.decide(approval!.id, 'allow')
    expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
    expect(decided).toMatchObject({ behavior: 'allow', updatedInput: { command: 'npm test' }, decisionClassification: 'user_temporary' })
  })

  it('carries a validated refusal note in the SDK denial alone and never changes the permission rule', async () => {
    let decided: unknown
    const t = await computer(async (query, sent) => {
      const ask = query.options.canUseTool
      if (typeof ask !== 'function') throw new Error('missing permission callback')
      decided = await ask('Bash', { command: 'npm test' }, { signal: new AbortController().signal, toolUseID: 'toolu_note' })
      query.reply(sent, 'done')
    })
    expect(t.driver.capabilities?.permission?.rejectionNote).toBe(true)
    const bridge = await t.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const { sessionId } = await bridge.createTask({ prompt: 'try tests', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
    await until(bridge, sessionId, detail => detail.summary.status === 'waiting-approval')
    const [approval] = bridge.approvals()
    if (!approval) throw new Error('missing approval')
    await expect(bridge.decide(approval.id, 'allow', { note: 'ignored?' })).rejects.toMatchObject({ code: 'invalid-note' })
    await expect(bridge.decide(approval.id, 'reject', { note: 'a\u202eb' })).rejects.toMatchObject({ code: 'invalid-note' })
    expect(await bridge.decide(approval.id, 'reject', { note: '  Only lint the docs.  ' })).toBe(true)
    expect(await bridge.decide(approval.id, 'allow')).toBe(false)
    const detail = await settled(bridge, sessionId)
    expect(decided).toMatchObject({
      behavior: 'deny',
      message: 'User refused permission to run tool\nOnly lint the docs.',
      decisionClassification: 'user_reject',
    })
    expect(decided).not.toHaveProperty('updatedPermissions')
    expect(JSON.stringify(detail)).not.toContain('Only lint the docs.')
  })

  it('asks the person Claude’s own question on the question card and gives Claude the answer', async () => {
    let decided: unknown
    const t = await computer(
      async (query, prompt) => {
        const ask = query.options.canUseTool as (tool: string, input: unknown, context: unknown) => Promise<unknown>
        decided = await ask(
          'AskUserQuestion',
          { questions: [{ question: 'Which colour?', options: [{ label: 'Blue' }, { label: 'Green' }] }] },
          { signal: new AbortController().signal, toolUseID: 'toolu_q' },
        )
        query.reply(prompt, 'noted')
      },
      {
        askUser: async input => {
          expect(input.prompt).toBe('Which colour?')
          expect(input.questions[0]!.options.map(option => option.label)).toEqual(['Blue', 'Green'])
          return {
            text: JSON.stringify({
              kind: 'latch.question-result',
              requestId: 'r',
              answers: [{ questionId: input.questions[0]!.id, label: 'Which colour?', optionIds: ['o1'], choices: ['Green'] }],
            }),
          }
        },
      },
    )
    const bridge = await t.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const { sessionId } = await bridge.createTask({ prompt: 'ask me', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
    const detail = await settled(bridge, sessionId)
    expect(detail.summary.status).toBe('idle')
    expect(said(detail)).toContain('noted')
    expect(decided).toMatchObject({ behavior: 'allow', updatedInput: { answers: { 'Which colour?': 'Green' } } })
  })

  it('keeps a background Claude subagent running past parent idle, batches its steps, and settles cleanly on task_notification', async () => {
    let activeQuery: ScriptedQuery | undefined
    const t = await computer(async (query, prompt) => {
      activeQuery = query
      query.send({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'm-parent-1',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_bg',
              name: 'Agent',
              input: {
                subagent_type: 'general-purpose',
                description: 'Inspect repository',
                prompt: 'Audit modules',
                run_in_background: true,
              },
            },
          ],
        },
      })
      query.send({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-bg-1',
        tool_use_id: 'toolu_bg',
        description: 'Inspect repository',
        is_backgrounded: true,
      })
      query.send({
        type: 'user',
        parent_tool_use_id: null,
        tool_use_result: {
          status: 'async_launched',
          isAsync: true,
          agentId: 'task-bg-1',
          description: 'Inspect repository',
          prompt: 'Audit modules',
          outputFile: '/tmp/out',
        },
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_bg',
              content: 'Async agent launched successfully. (This tool result is internal metadata)',
            },
          ],
        },
      })
      query.send({
        type: 'assistant',
        parent_tool_use_id: null,
        message: { id: 'm-parent-2', content: [{ type: 'text', text: 'Dispatched background agent.' }] },
      })
      query.send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        user_message_uuid: prompt.uuid,
        usage: { input_tokens: 10, output_tokens: 5 },
      })
    })
    const bridge = await t.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const { sessionId } = await bridge.createTask({ prompt: 'run bg', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
    const afterTurn = await settled(bridge, sessionId)
    expect(afterTurn.summary.status).toBe('idle')
    const subBefore = afterTurn.messages.find(m => m.subagent)?.subagent
    expect(subBefore).toMatchObject({
      title: 'general-purpose',
      description: 'Inspect repository',
      status: 'running',
      async: true,
      stoppable: true,
    })
    expect(subBefore?.result).toBeUndefined()

    // Background child emits a burst of 12 tool steps after parent turn settled; runtime batches them cleanly.
    let notices = 0
    const off = bridge.subscribe(changedId => {
      if (changedId === sessionId) notices++
    })
    for (let i = 0; i < 12; i++) {
      activeQuery!.send({
        type: 'assistant',
        parent_tool_use_id: 'toolu_bg',
        message: {
          id: `bg-m-${i}`,
          content: [{ type: 'tool_use', id: `bg-t-${i}`, name: 'Read', input: { file_path: `/work/file-${i}.ts` } }],
        },
      })
      activeQuery!.send({
        type: 'user',
        parent_tool_use_id: 'toolu_bg',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `bg-t-${i}`, content: `body ${i}` }] },
      })
    }
    const mid = await until(bridge, sessionId, d => (d.messages.find(m => m.subagent)?.subagent?.steps.length ?? 0) === 12)
    expect(notices).toBeLessThan(12)
    expect(mid.messages.find(m => m.subagent)?.subagent?.status).toBe('running')
    off()

    // Completion notification settles the subagent cleanly and releases unsettled-child guards.
    activeQuery!.send({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'task-bg-1',
      tool_use_id: 'toolu_bg',
      status: 'completed',
      output_file: '/tmp/out',
      summary: 'Audit complete: 12 files checked.',
    })
    const done = await until(bridge, sessionId, d => d.messages.find(m => m.subagent)?.subagent?.status === 'done')
    const subDone = done.messages.find(m => m.subagent)!.subagent!
    expect(subDone.stoppable).toBeUndefined()
    expect(subDone.result).toBe('Audit complete: 12 files checked.')
    expect(subDone.stats?.completedAt).toBeDefined()
  })

  it('keeps a subagent of an earlier turn open through a stop and a failure, and shows each time it goes on again', async () => {
    const task = (subtype: string, run_id: string, rest: Record<string, unknown>) => ({
      type: 'system',
      subtype,
      task_id: 'task-1',
      run_id,
      ...rest,
    })
    const t = await computer(async (query, prompt) => {
      if (query.prompts.length > 1) return
      query.send({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'm-1',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_bg',
              name: 'Agent',
              input: { subagent_type: 'Explore', prompt: 'look', run_in_background: true },
            },
          ],
        },
      })
      query.send(task('task_started', '01', { tool_use_id: 'toolu_bg', is_backgrounded: true }))
      query.send({
        type: 'user',
        parent_tool_use_id: null,
        tool_use_result: { status: 'async_launched', agentId: 'task-1' },
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_bg', content: 'Async agent launched successfully.' }],
        },
      })
      query.reply(prompt, 'left one')
    })
    const bridge = await t.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const { sessionId } = await bridge.createTask({ prompt: 'go', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
    await settled(bridge, sessionId)
    const query = t.queries.at(-1)!
    expect(query.options.perTaskStopAffordance).toBe(true)
    const subagent = (detail: DriverTaskDetail) => detail.messages.find(message => message.subagent)!.subagent!
    const ended = { type: 'result', subtype: 'error_during_execution', is_error: true }

    await bridge.prompt(sessionId, 'stopped', rid())
    await vi.waitFor(() => expect(query.prompts).toHaveLength(2))
    const stop = bridge.cancel(sessionId)
    query.send(ended)
    await stop
    const stopped = await settled(bridge, sessionId)
    expect(stopped.summary.status).toBe('cancelled')
    expect(subagent(stopped)).toMatchObject({ status: 'running', stoppable: true })

    await bridge.prompt(sessionId, 'fails', rid())
    await vi.waitFor(() => expect(query.prompts).toHaveLength(3))
    query.send(ended)
    const failed = await settled(bridge, sessionId)
    expect(failed.summary.status).toBe('failed')
    expect(subagent(failed).status).toBe('running')
    const row = failed.messages.find(message => message.subagent)!
    const entry = { id: row.id, kind: 'agent', label: 'Explore', since: row.createdAt, messageId: row.id, stoppable: true }
    expect(failed.background).toEqual([entry])
    expect(failed.summary.background).toEqual({ tasks: 1, commands: 0 })
    const stopTask = vi.spyOn(query, 'stopTask')
    expect(await bridge.stopBackground!(sessionId, row.id)).toBe(true)
    expect(stopTask).toHaveBeenCalledWith('task-1')
    expect((await bridge.detail(sessionId)).background).toEqual([{ ...entry, stopping: true }])

    query.send(task('task_notification', '01', { status: 'completed', summary: 'first' }))
    const done = await until(bridge, sessionId, detail => subagent(detail).status === 'done')
    expect(subagent(done)).toMatchObject({ result: 'first', stats: { completedAt: expect.any(String) } })
    expect(done.background).toBeUndefined()
    query.send(task('task_started', '01', {}))
    query.send(task('task_started', '02', { tool_use_id: 'toolu_message', is_backgrounded: true }))
    query.send(task('task_updated', '01', { patch: { status: 'completed' } }))
    query.send(task('task_notification', '01', { status: 'completed', summary: 'late' }))
    const again = await until(bridge, sessionId, detail => subagent(detail).status === 'running')
    expect(subagent(again)).toMatchObject({ stoppable: true })
    expect(subagent(again).stats?.completedAt).toBeUndefined()
    query.send(task('task_notification', '02', { status: 'completed', summary: 'second' }))
    const last = await until(bridge, sessionId, detail => subagent(detail).status === 'done')
    expect(subagent(last).result).toBe('second')
    expect(last.messages.filter(message => message.subagent)).toHaveLength(1)

    await bridge.close()
    expect(subagent(await (await t.open()).detail(sessionId)).status).toBe('done')
  })

  it('withdraws pending permission and question cards in the runtime when the SDK aborts their AbortSignal', async () => {
    let permAbort!: AbortController
    let qAbort!: AbortController
    let permResult: unknown
    let qError: unknown
    let askStarted!: () => void
    const askReady = new Promise<void>(resolve => (askStarted = resolve))
    let askAborted = false
    const t = await computer(
      async (query, prompt) => {
        const ask = query.options.canUseTool as (tool: string, input: unknown, context: unknown) => Promise<unknown>
        permAbort = new AbortController()
        permResult = await ask('Bash', { command: 'echo wait' }, { signal: permAbort.signal, toolUseID: 'toolu_abort_perm' })
        qAbort = new AbortController()
        try {
          await ask(
            'AskUserQuestion',
            { questions: [{ question: 'Pick?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
            { signal: qAbort.signal, toolUseID: 'toolu_abort_q' },
          )
        } catch (error) {
          qError = error
        }
        query.reply(prompt, 'recovered')
      },
      {
        askUser: input =>
          new Promise((_resolve, reject) => {
            askStarted()
            input.signal.addEventListener(
              'abort',
              () => {
                askAborted = true
                reject(new Error('aborted'))
              },
              { once: true },
            )
          }),
      },
    )
    const bridge = await t.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const { sessionId } = await bridge.createTask({ prompt: 'abort asks', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })

    await until(bridge, sessionId, detail => detail.summary.status === 'waiting-approval')
    expect(bridge.approvals()).toHaveLength(1)
    permAbort.abort()
    await askReady
    expect(bridge.approvals()).toEqual([])
    qAbort.abort()

    const done = await settled(bridge, sessionId)
    expect(done.summary.status).toBe('idle')
    expect(said(done)).toContain('recovered')
    expect(permResult).toMatchObject({ behavior: 'deny', toolUseID: 'toolu_abort_perm' })
    expect(askAborted).toBe(true)
    expect(qError).toBeInstanceOf(Error)
  })

  it('blanks the gateway token env on Latch-provided MCP servers when Claude runs through a launch-routed model gateway', async () => {
    const token = `lmg1.${'g'.repeat(43)}`
    const modelGateway: ModelGateway = {
      open: () => ({
        baseURL: 'http://127.0.0.1:19999',
        token,
        models: ['default'],
        modelCapabilities: {},
        setThinking: () => {},
        active: () => true,
        requests: () => 1,
        takeTurn: () => ({ requests: 1, models: [{ model: 'default', requests: 1 }] }),
        close: () => {},
      }),
    }
    const t = await computer(async (query, prompt) => query.reply(prompt, 'routed ok'), {
      modelGateway,
      proposeWork: async () => ({ id: 'p-1', kind: 'todo' }) as never,
      securityEvent: () => {},
    })
    const bridge = await t.open()
    const route: ModelRoute = { providerId: 'svc', model: 'default', wire: 'anthropic-messages', origin: 'http://127.0.0.1:19999' }
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main, modelRoute: route })
    const { sessionId } = await bridge.createTask({
      prompt: 'with gateway',
      requestId: rid(),
      cwd: t.main,
      modelRoute: route,
      workProposals: true,
      expectedLaunchHash: launchHash,
    })
    const done = await settled(bridge, sessionId)
    expect(done.summary.status).toBe('idle')
    const mcpServers = t.queries[0]!.options.mcpServers as Record<string, { env?: Record<string, string> }>
    expect(mcpServers['latch-skills']?.env).toMatchObject({ ANTHROPIC_AUTH_TOKEN: '' })
  })
})

describe('Claude’s own store under the runtime (a configuration directory of the test’s own)', () => {
  const S1 = '11111111-1111-4111-8111-111111111111'

  async function withStore(store: boolean) {
    const fixture = await claudeFixture()
    cleanups.push(() => fixture.remove())
    // Where `claude` keeps its store comes from the Host's environment (or its login shell), never a definition.
    vi.stubEnv('CLAUDE_CONFIG_DIR', fixture.config)
    cleanups.push(() => void vi.unstubAllEnvs())
    const t = await computer(async (query, prompt) => query.reply(prompt, 'ok'), {}, { options: { claudeStore: store } })
    return { ...t, fixture }
  }

  /** The transcript `claude` would have written for the session, keyed by the prompt's own ID. */
  async function transcript(fixture: ClaudeFixture, sessionId: string, promptId: string, cwd: string) {
    const l = line(sessionId, cwd, 'sdk-ts')
    return fixture.write(sessionId, [
      l(prompt(promptId, null, 'one')),
      l(answer(uuidOf(2), promptId, 'msg_1', [{ type: 'text', text: 'ok' }])),
    ])
  }

  it('deletes the transcript of a session Latch started, and of one recorded before it could', async () => {
    const t = await withStore(false)
    // Recorded without the Host's leave: `deletable` stays false on record.
    let bridge = await t.open(false)
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const { sessionId } = await bridge.createTask({ prompt: 'one', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
    await settled(bridge, sessionId)
    const claudeId = t.queries[0]!.options.sessionId as string
    const promptId = (await bridge.detail(sessionId)).messages.find(message => message.role === 'user')!.id
    // Without the leave, the turn went out under an ID of the wire's own.
    expect(t.queries[0]!.options).not.toHaveProperty('resume')
    await bridge.close()
    const file = await transcript(t.fixture, claudeId, promptId, t.main)
    // Nothing of the project is needed to delete it: its Claude settings changed and it is no longer listed.
    await mkdir(join(t.main, '.claude'), { recursive: true })
    await writeFile(join(t.main, '.claude', 'settings.json'), '{"permissions":{}}')
    bridge = await t.open(true, [])
    await bridge.remove!(sessionId)
    await vi.waitFor(() => expect(existsSync(file)).toBe(false), { timeout: 8_000, interval: 20 })
  })

  it('marks the turn with Latch’s message ID, so a fork can find it', async () => {
    const t = await withStore(true)
    const bridge = await t.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const { sessionId } = await bridge.createTask({ prompt: 'one', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
    const detail = await settled(bridge, sessionId)
    const first = detail.messages.find(message => message.role === 'user')!
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/u)
    expect(t.queries[0]!.calls).toContainEqual(['prompt'])
    expect(t.queries[0]!.prompts.at(0)?.uuid).toBe(first.id)
  })

  it('imports a terminal session, keeps its original unless the person chooses to delete it too', async () => {
    const t = await withStore(true)
    const l = line(S1, t.main)
    const file = await t.fixture.write(S1, [
      l(prompt(uuidOf(1), null, 'from the terminal')),
      l(answer(uuidOf(2), uuidOf(1), 'msg_1', [{ type: 'text', text: 'hello back' }])),
    ])
    const bridge = await t.open()
    const listed = await bridge.listExternalSessions!()
    expect(listed.sessions.map(row => row.agentSessionId)).toEqual([S1])
    const place = { agentSessionId: S1, cwd: t.main, workspaceId: 'proj', folders: [{ id: 'main', path: t.main }] }
    const load = await bridge.loadExternalSession!(place)
    expect(load.messages.map(message => `${message.role}:${message.text}`)).toEqual(['user:from the terminal', 'assistant:hello back'])
    expect(load.useUnknown).toBe(true)
    const kept = await bridge.adoptExternalSession!({ ...place, sessionId: `task-${randomUUID()}`, loadId: load.loadId, title: 'imported' })
    await bridge.remove!(kept.sessionId)
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(existsSync(file)).toBe(true)
    const gone = await bridge.adoptExternalSession!({ ...place, sessionId: `task-${randomUUID()}`, title: 'imported again' })
    await bridge.remove!(gone.sessionId, { original: true })
    await vi.waitFor(() => expect(existsSync(file)).toBe(false), { timeout: 8_000, interval: 20 })
  })

  it('brings in nothing and deletes nothing of Claude’s without the Host’s leave', async () => {
    const t = await withStore(false)
    await t.fixture.write(S1, [line(S1, t.main)(prompt(uuidOf(1), null, 'from the terminal'))])
    expect(t.driver.historyImport).toBeUndefined()
    expect(t.driver.historyDelete).toBeUndefined()
    const bridge = await t.open(false)
    await expect(bridge.listExternalSessions!()).rejects.toMatchObject({ code: 'history-not-supported' })
  })

  it.runIf(claudeStoreAvailable())('starts in the mode Claude’s own settings configure, with the widening on record first', async () => {
    const fixture = await claudeFixture()
    cleanups.push(() => fixture.remove())
    await writeFile(join(fixture.config, 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }))
    const widened: Array<{ sessionId: string; mode: string; requestId: string; source?: string }> = []
    const t = await computer(
      async (query, prompt) => query.reply(prompt, 'ok'),
      { modeWidened: async input => void widened.push(input) },
      { options: { claudeStore: true }, accountDirectory: fixture.config },
    )
    const bridge = await t.open()
    // What the Host reads for the draft and again for the session's own directory, in a process that starts nothing.
    expect(await bridge.cliStartMode!(t.main)).toEqual({ mode: 'acceptEdits', wider: true })
    // The draft's own read carries it, so the page can show which mode such a start will begin in.
    await bridge.readCatalogue!({ auto: false })
    expect(bridge.catalogue!()).toMatchObject({ cliStartMode: 'acceptEdits' })
    const config = [{ configId: LADDER_MODE, value: 'acceptEdits' }]
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main, config })
    const requestId = rid()
    const { sessionId } = await bridge.createTask({
      prompt: 'one',
      requestId,
      cwd: t.main,
      config,
      cliStartMode: 'acceptEdits',
      expectedLaunchHash: launchHash,
    })
    expect(widened).toEqual([{ sessionId, mode: 'acceptEdits', requestId, source: 'cli-default' }])
    expect((await settled(bridge, sessionId)).summary.status).toBe('idle')
    // The draft's read opened one of its own, so the session's is the last.
    expect(t.queries.at(-1)!.calls.slice(0, 2)).toEqual([['setPermissionMode', 'acceptEdits'], ['prompt']])
    expect((await bridge.detail(sessionId)).permission).toMatchObject({ expectedMode: 'acceptEdits' })
    // A start that nobody made by hand carries no configured mode, so the same settings leave it in the one that asks.
    const unattended = await bridge.createTask({ prompt: 'two', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
    expect((await settled(bridge, unattended.sessionId)).summary.status).toBe('idle')
    expect(t.queries.at(-1)!.calls).not.toContainEqual(['setPermissionMode', 'acceptEdits'])
    expect((await bridge.detail(unattended.sessionId)).permission).toMatchObject({ expectedMode: 'default' })
    expect(widened).toHaveLength(1)
  })

  it.runIf(claudeStoreAvailable())('finds out from Claude’s record whether it had read what a restart cut off', async () => {
    const fixture = await claudeFixture()
    cleanups.push(() => fixture.remove())
    const t = await computer(async () => {}, {}, { options: { claudeStore: true }, accountDirectory: fixture.config })
    let bridge = await t.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const { sessionId } = await bridge.createTask({ prompt: 'one', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
    await vi.waitFor(() => expect(t.queries[0]?.prompts).toHaveLength(1), { timeout: 8_000 })
    await bridge.steer!(sessionId, 'read', rid())
    await bridge.steer!(sessionId, 'dropped', rid())
    await bridge.close()
    const query = t.queries[0]!
    const [first, read] = query.prompts.map(item => String(item.uuid))
    const id = String(query.options.sessionId)
    const row = line(id, t.main)
    const soon = new Date(Date.now() + 60_000).toISOString()
    const record = [row(prompt(first!, null, 'one')), { ...row(prompt(read!, first!, 'read')), timestamp: new Date().toISOString() }]
    const fates = async () => (await bridge.detail(sessionId)).messages.flatMap(message => message.steerDelivery ?? [])
    const reopen = async () => {
      await bridge.close()
      bridge = await t.open()
      expect(await fates()).toContain('unknown')
      await bridge.warm!(sessionId)
    }
    await fixture.write(id, [record[0]!, { ...record[1]!, timestamp: '2026-11-01T00:00:00.000Z' }])
    await reopen()
    // Nothing in the record is later than the second one: it says nothing of it.
    await vi.waitFor(async () => expect(await fates()).toEqual(['consumed', 'unknown']), { timeout: 8_000 })
    await fixture.write(id, [...record, { ...row(answer(uuidOf(9), read!, 'm', [{ type: 'text', text: 'seen' }])), timestamp: soon }])
    await reopen()
    await vi.waitFor(async () => expect(await fates()).toEqual(['consumed', 'not-delivered']), { timeout: 8_000 })
    // Neither was sent again.
    expect(t.queries.slice(1).flatMap(item => item.prompts)).toEqual([])
  })

  it.runIf(claudeStoreAvailable())('opens a session anew that went on outside Latch, and no other', async () => {
    const fixture = await claudeFixture()
    cleanups.push(() => fixture.remove())
    let written = 0
    const write = (query: ScriptedQuery, text: string) => {
      const id = String(query.options.sessionId ?? query.options.resume)
      const row = line(id, t.main)(prompt(uuidOf(++written), written > 1 ? uuidOf(written - 1) : null, text))
      appendFileSync(join(fixture.projectDir, `${id}.jsonl`), `${JSON.stringify(row)}\n`)
    }
    const t = await computer(
      async (query, asked) => {
        write(query, 'from Latch')
        query.reply(asked, 'ok')
      },
      {},
      { options: { claudeStore: true }, accountDirectory: fixture.config },
    )
    const bridge = await t.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const { sessionId } = await bridge.createTask({ prompt: 'one', requestId: rid(), cwd: t.main, expectedLaunchHash: launchHash })
    await settled(bridge, sessionId)
    const quiet = () => new Promise(resolve => setTimeout(resolve, 700))
    await quiet()
    await bridge.prompt(sessionId, 'two', rid())
    await settled(bridge, sessionId)
    await quiet()
    expect(t.queries).toHaveLength(1)
    write(t.queries[0]!, 'from elsewhere')
    await bridge.prompt(sessionId, 'three', rid())
    const detail = await settled(bridge, sessionId)
    expect(t.queries).toHaveLength(2)
    expect(t.queries[1]!.options.resume).toBe(t.queries[0]!.options.sessionId)
    const texts = detail.messages.map(row => row.text)
    expect(texts.indexOf('这个会话在 Latch 之外继续过，Claude Agent 已重新打开它。')).toBe(texts.indexOf('three') - 1)
    await bridge.prompt(sessionId, 'four', rid())
    await settled(bridge, sessionId)
    expect(t.queries).toHaveLength(2)
  })

  it('lists only the bound Claude account even when the Host uses another Claude home', async () => {
    const original = await withStore(true)
    const selected = await claudeFixture()
    cleanups.push(() => selected.remove())
    const t = await computer(
      async (query, prompt) => query.reply(prompt, 'ok'),
      {},
      { options: { claudeStore: true }, accountDirectory: selected.config },
    )
    const bridge = await t.open()
    const other = await original.open()
    await original.fixture.write(S1, [line(S1, original.main)(prompt(uuidOf(1), null, 'personal'))])
    const selectedId = uuidOf(41)
    await selected.write(selectedId, [line(selectedId, t.main)(prompt(uuidOf(2), null, 'work'))])
    expect(bridge.historyStore!()).not.toBe(other.historyStore!())
    expect((await bridge.listExternalSessions!()).sessions.map(item => item.agentSessionId)).toEqual([selectedId])
    expect((await other.listExternalSessions!()).sessions.map(item => item.agentSessionId)).toEqual([S1])
  })

  it('counts both routes as one store, Claude’s configuration directory, so a session is brought in once', async () => {
    const t = await withStore(true)
    const direct = await t.open()
    const adapter = (
      await activate(
        createAcpAgentPlugin(
          {
            id: 'claude-acp',
            name: 'Claude Agent',
            presetId: 'claude-agent',
            command: '/opt/x/claude-agent-acp',
            args: [],
            env: {},
            enabled: true,
          },
          FAST,
        ),
      )
    ).create({
      dataDir: join(t.fixture.root, 'adapter-data'),
      workspaceRoot: t.main,
      tmpRoot: join(t.fixture.root, 'adapter-tmp'),
      workspaces: () => [t.main],
      projects: () => [],
      providerId: 'unused',
      registry: { acquire: () => ({}) as never },
    } as unknown as HarnessHostOptions)
    expect(direct.historyStore!()).toBe(adapter.historyStore!())
    expect(direct.historyStore!()).toMatch(/^claude-config:[0-9a-f]{64}$/u)
  })

  it('auto-invalidates cached models on CLI proxy change, recycles idle processes, flags unavailable session models and preserves history', async () => {
    let activeModels = [
      {
        value: 'proxy-a-sonnet',
        displayName: 'Proxy A Sonnet',
        resolvedModel: 'proxy-a-sonnet',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high'],
      },
      {
        value: 'proxy-a-opus',
        displayName: 'Proxy A Opus',
        resolvedModel: 'proxy-a-opus',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high'],
      },
    ]
    let currentDigest = 'a'.repeat(64)
    const t = await computer(
      async (query, promptMsg) => query.reply(promptMsg, `answered-on-${activeModels[0]!.value}`),
      {},
      {
        options: {
          storeAccess: {
            configDigest: () => currentDigest,
          },
        },
      },
    )
    setClaudeQuery(({ prompt: promptStream, options }) => {
      const snapshot = activeModels
      const made = new ScriptedQuery(options, promptStream, async (query, promptMsg) =>
        query.reply(promptMsg, `answered:${snapshot.map(item => item.value).join(',')}`),
      )
      made.context = { totalTokens: 10, maxTokens: 1000, model: snapshot[0]!.value }
      made.initializationResult = async () => ({ models: snapshot, commands: [] })
      t.queries.push(made)
      return made
    })

    const bridge = await t.open()
    expect((await bridge.readCatalogue!({ auto: true })).ran).toBe(true)
    expect(
      bridge.catalogue!()
        ?.options.find(item => item.category === 'model')
        ?.options.map(item => item.value),
    ).toEqual(['proxy-a-sonnet', 'proxy-a-opus'])
    expect(bridge.catalogueRead!()?.last?.ok).toBe(true)

    const { launchHash } = await bridge.launchPreview!({ cwd: t.main })
    const first = await bridge.createTask({
      prompt: 'turn one on proxy A',
      requestId: rid(),
      cwd: t.main,
      expectedLaunchHash: launchHash,
      config: [{ configId: 'model', value: 'proxy-a-opus' }],
    })
    const second = await bridge.createTask({
      prompt: 'session two on proxy A',
      requestId: rid(),
      cwd: t.main,
      expectedLaunchHash: launchHash,
      config: [{ configId: 'model', value: 'proxy-a-opus' }],
    })
    expect((await settled(bridge, first.sessionId)).summary.status).toBe('idle')
    expect((await settled(bridge, second.sessionId)).summary.status).toBe('idle')

    // User switches Claude CLI from Proxy A to Proxy B outside Latch.
    currentDigest = 'b'.repeat(64)
    activeModels = [
      {
        value: 'proxy-b-glm',
        displayName: 'Proxy B GLM',
        resolvedModel: 'proxy-b-glm',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high'],
      },
      {
        value: 'proxy-b-deepseek',
        displayName: 'Proxy B DeepSeek',
        resolvedModel: 'proxy-b-deepseek',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high'],
      },
    ]

    // Cached catalogue and catalogueRead invalidate immediately without invalidating launchHash.
    expect(bridge.catalogue!()).toBeUndefined()
    expect(bridge.catalogueRead!()?.last).toBeUndefined()
    expect((await bridge.launchPreview!({ cwd: t.main })).launchHash).toBe(launchHash)

    // Auto-prefetch runs again without manual refresh and learns Proxy B's models (without fabricating 'default').
    expect((await bridge.readCatalogue!({ auto: true })).ran).toBe(true)
    expect(
      bridge.catalogue!()
        ?.options.find(item => item.category === 'model')
        ?.options.map(item => item.value),
    ).toEqual(['proxy-b-glm', 'proxy-b-deepseek'])

    // Existing session projects the disappeared Proxy A model as unavailable alongside Proxy B's models, keeping history.
    const projected = await bridge.detail(first.sessionId)
    expect(said(projected)).toContain('answered:proxy-a-sonnet,proxy-a-opus')
    const modelOption = projected.config?.find(item => item.category === 'model')
    expect(modelOption?.currentValue).toBe('proxy-a-opus')
    expect(modelOption?.options).toEqual([
      { value: 'proxy-a-opus', name: 'Proxy A Opus', unavailable: 'Claude Agent 当前没有这个模型，请重新选择' },
      { value: 'proxy-b-glm', name: 'Proxy B GLM' },
      { value: 'proxy-b-deepseek', name: 'Proxy B DeepSeek' },
    ])

    // Sending without re-selecting recycles the idle Proxy A process and refuses before sending with 409 model-unavailable.
    const queriesBeforeSend = t.queries.length
    await expect(bridge.prompt(first.sessionId, 'turn two without switching', rid())).rejects.toMatchObject({
      status: 409,
      code: 'model-unavailable',
    })
    expect(t.queries.length).toBeGreaterThan(queriesBeforeSend)
    expect(t.queries.at(-1)!.prompts).toHaveLength(0)
    expect((await bridge.detail(first.sessionId)).messages.filter(item => item.role === 'user').map(item => item.text)).toEqual([
      'turn one on proxy A',
    ])

    // Re-selecting a Proxy B model in an existing session recycles the stale Proxy A process and continues with full history.
    await expect(bridge.setConfig!(second.sessionId, 'model', 'proxy-a-opus')).rejects.toMatchObject({
      status: 400,
      code: 'config-value-invalid',
    })
    await bridge.setConfig!(second.sessionId, 'model', 'proxy-b-deepseek')
    await bridge.prompt(second.sessionId, 'turn two on proxy B', rid())
    const continued = await settled(bridge, second.sessionId)
    expect(continued.summary.status).toBe('idle')
    expect(continued.config?.find(item => item.category === 'model')?.currentValue).toBe('proxy-b-deepseek')
    expect(continued.messages.filter(item => item.role === 'user').map(item => item.text)).toEqual([
      'session two on proxy A',
      'turn two on proxy B',
    ])
    expect(said(continued)).toContain('answered:proxy-b-glm,proxy-b-deepseek')
  })
})

it('shows the limits while the process asked still leaves, and ends that one within its own time as it closes', async () => {
  const t = await computer(async () => {})
  let pid = 0
  const usage = async function (this: ScriptedQuery) {
    const spawn = this.options.spawnClaudeCodeProcess as (options: ClaudeSpawnOptions) => { stdout: NodeJS.ReadableStream }
    // It does not leave when told to.
    const script = 'console.log(process.pid); setInterval(() => {}, 1000)'
    const { stdout } = spawn({ command: process.execPath, args: ['-e', script], env: {}, signal: new AbortController().signal })
    pid = await new Promise<number>(resolve => stdout.once('data', (chunk: Buffer) => resolve(Number(chunk.toString()))))
    return { rate_limits_available: true, rate_limits: { five_hour: { utilization: 42, resets_at: null } } }
  }
  Object.assign(ScriptedQuery.prototype, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage })
  cleanups.push(() => void Reflect.deleteProperty(ScriptedQuery.prototype, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'))
  const bridge = await t.open()
  await bridge.refreshQuota!()
  expect(bridge.quota!()).toMatchObject({ windows: [{ usedPercent: 42 }] })
  expect(groupAlive(pid)).toBe(true)
  await bridge.close()
  expect(groupAlive(pid)).toBe(false)
})
