import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { CONTEXT_WINDOW_HISTORY_LIMIT, type DriverTaskDetail, type Message } from '@latch-code/protocol'
import type { Bridge, HarnessDriver, HarnessPlugin } from '@latch-code/sdk'
import { setKnownSecrets } from '@latch-code/core/node-kit'
import { FAKE_ACP_AGENT, FAKE_CODEX_APP_SERVER } from '@latch-code/testkit'
import { createAcpAgentPlugin, type AcpAgentOptions } from '../src/index.ts'
import { TOOL_TEXT_LIMIT } from '../src/mapping.ts'
import { createAcpStore } from '../src/store.ts'
import { CodexWire } from '../src/wires/codex.ts'
import { narrowReads } from './helpers/narrow-reads.ts'
import { storedState, storedText } from './helpers/stored.ts'

const FAST: AcpAgentOptions = { cancelGraceMs: 300, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, log: () => {} }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

let requests = 0
const rid = () => `batching-${++requests}`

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

/** A bridge on the fake agent, in fresh directories. */
async function open(resumable = false) {
  const root = await mkdtemp(join(tmpdir(), 'latch-batching-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const tmpRoot = join(root, 'run-tmp')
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
        env: {
          FAKE_ACP_STATE: join(root, 'agent-state.json'),
          FAKE_ACP_LOG: join(root, 'agent.log'),
          ...(resumable ? { FAKE_ACP_CAPS: 'resume' } : {}),
        },
      },
      FAST,
    ),
  )
  const reopen = async (): Promise<Bridge> => {
    const bridge = driver.create({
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
    cleanups.push(() => bridge.close())
    await bridge.start()
    return bridge
  }
  return { bridge: await reopen(), dataDir, workspace, reopen }
}

async function start(bridge: Bridge, workspace: string, prompt: string): Promise<string> {
  const { launchHash } = await bridge.launchPreview!({ cwd: workspace })
  const { sessionId } = await bridge.createTask({ prompt, requestId: rid(), cwd: workspace, expectedLaunchHash: launchHash })
  return sessionId
}

async function until(bridge: Bridge, id: string, predicate: (detail: DriverTaskDetail) => boolean): Promise<DriverTaskDetail> {
  await vi.waitFor(async () => expect(predicate(await bridge.detail(id))).toBe(true), { timeout: 8_000, interval: 10 })
  return bridge.detail(id)
}

const settled = (bridge: Bridge, id: string) =>
  until(bridge, id, detail => detail.summary.status !== 'running' && detail.summary.status !== 'waiting-approval')

it('keeps the cached record of other sessions when one session takes a turn', async () => {
  const { bridge, workspace } = await open()
  const busy = await start(bridge, workspace, 'echo one')
  const other = await start(bridge, workspace, 'echo two')
  await settled(bridge, busy)
  const before = await settled(bridge, other)
  await bridge.prompt(busy, 'echo again', rid())
  await settled(bridge, busy)
  const after = await bridge.detail(other)
  expect(after.cursor).toBe(before.cursor)
  // The same frozen rows: the other session's detail was not cloned again.
  expect(after.messages.length).toBeGreaterThan(0)
  after.messages.forEach((message, index) => expect(message).toBe(before.messages[index]))
})

it('refreshes the expired breakdown and carried plan while retaining unchanged earlier rows across a new turn', async () => {
  const { bridge, workspace, dataDir, reopen } = await open(true)
  const id = await start(bridge, workspace, 'echo first')
  await settled(bridge, id)
  await bridge.close()
  const plan = [{ content: 'Existing step', status: 'completed' as const, priority: 'medium' as const }]
  const store = createAcpStore(dataDir)
  try {
    const state = await store.load()
    const task = state.tasks[id]
    task.plan = plan
    task.messages.unshift(
      ...Array.from({ length: CONTEXT_WINDOW_HISTORY_LIMIT - 1 }, (_, index): Message => ({
        id: `old-${index}`,
        role: 'user',
        text: 'Earlier',
        turn: {
          contextWindow: {
            used: 10,
            at: '2026-01-01T00:00:00.000Z',
            breakdown: { measurement: 'full', categories: [{ kind: 'used', tokens: 10 }] },
          },
        },
      })),
    )
    await store.commit(state, id)
  } finally {
    await store.close()
  }
  const again = await reopen()
  await again.warm?.(id)
  const before = await again.detail(id)
  expect(before.messages[0].turn?.contextWindow?.breakdown).toBeDefined()
  await again.prompt(id, 'echo next', rid())
  const after = await settled(again, id)
  expect(after.messages[0].turn?.contextWindow?.breakdown).toBeUndefined()
  expect(after.messages[1]).toBe(before.messages[1])
  expect(after.messages[CONTEXT_WINDOW_HISTORY_LIMIT - 1].turn?.plan).toEqual(plan)
  expect(after.messages.findLast(row => row.role === 'user')?.turn?.endedAt).toBeDefined()
  expect(before.messages[0].turn?.contextWindow?.breakdown).toBeDefined()
})

it('keeps the frozen copy of each row a new turn of the same session left as it was', async () => {
  const { bridge, workspace } = await open()
  const id = await start(bridge, workspace, 'echo one')
  const before = await settled(bridge, id)
  await bridge.prompt(id, 'echo again', rid())
  const after = await settled(bridge, id)
  expect(after.cursor).toBeGreaterThan(before.cursor)
  expect(after.messages.length).toBeGreaterThan(before.messages.length)
  // A row equal to what it was is the same object; one that changed is a copy of its own.
  let kept = 0
  before.messages.forEach((message, index) => {
    const now = after.messages[index]!
    if (isDeepStrictEqual(now, message)) {
      expect(now).toBe(message)
      kept++
    } else expect(now).not.toBe(message)
  })
  expect(kept).toBeGreaterThan(0)
  for (const message of after.messages) expect(Object.isFrozen(message)).toBe(true)
})

/** Sends updates into a session's running turn as its agent does, or (`child`) as its subagent on its own session. */
function agentOf(bridge: Bridge, id: string, child = ''): (update: Record<string, unknown>) => void {
  const runtime = bridge as unknown as {
    lives: Map<string, unknown>
    runs: Map<string, { acpSessionId?: string }>
    onUpdate(live: unknown, params: unknown): void
  }
  const live = runtime.lives.get(id)
  const sessionId = runtime.runs.get(id)?.acpSessionId
  expect(live).toBeDefined()
  expect(sessionId).toBeDefined()
  return update => runtime.onUpdate(live, { sessionId: `${sessionId}${child}`, update })
}

const printed = (text: string, status = 'in_progress') => ({
  sessionUpdate: 'tool_call_update',
  toolCallId: 'call_1',
  status,
  content: [{ type: 'content', content: { type: 'text', text } }],
})
const toolRow = (detail: DriverTaskDetail): Message | undefined => detail.messages.find(message => message.role === 'tool')

/** A session whose turn runs one call (`call_1`) until it is stopped, with everything so far written. */
async function running(): Promise<{ bridge: Bridge; id: string; dataDir: string; stored: () => Promise<string> }> {
  const { bridge, dataDir, workspace } = await open()
  const id = await start(bridge, workspace, 'endturn')
  await until(bridge, id, detail => toolRow(detail)?.state === 'running')
  const stored = () => storedText(dataDir)
  await vi.waitFor(async () => expect(await stored()).toContain('Long job'))
  return { bridge, id, dataDir, stored }
}

it('does not replay an older checklist when its tool finishes, and restores the full latest plan', async () => {
  const { bridge, id, dataDir } = await running()
  const send = agentOf(bridge, id)
  const call = { sessionUpdate: 'tool_call', toolCallId: 'checklist', name: 'update_steps', kind: 'other', status: 'in_progress' }
  const steps = Array.from({ length: 300 }, (_, index) => ({ title: String(index), status: 'pending' }))
  send({ ...call, rawInput: { steps } })
  const entries = steps.map(({ title, status }) => ({ content: title, status }))
  expect((await bridge.detail(id)).plan).toEqual(entries)
  // A changed input on the same call is a real revision.
  send({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, rawInput: { steps: [{ title: 'Revised' }] } })
  expect((await bridge.detail(id)).plan).toEqual([{ content: 'Revised', status: 'pending' }])
  entries[299]!.status = 'completed'
  send({ sessionUpdate: 'plan', entries })
  const finish = { sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'completed' }
  send(finish)
  expect((await bridge.detail(id)).plan).toEqual(entries)
  send({ ...finish, rawInput: { steps: [{ title: 'Revised' }] } })
  expect((await bridge.detail(id)).plan).toEqual(entries)
  await bridge.cancel(id)
  await settled(bridge, id)
  await bridge.close()
  const store = createAcpStore(dataDir)
  try {
    const task = (await store.load()).tasks[id]!
    expect(task.plan).toEqual(entries)
    expect(task.messages.find(message => message.role === 'user')?.turn?.plan).toEqual(entries)
  } finally {
    await store.close()
  }
})

it('keeps the previous turn checklist on that turn, clears detail.plan on a new turn, and ignores stale completed plan echoes', async () => {
  const { bridge, id, dataDir } = await running()
  const send = agentOf(bridge, id)
  const settledPlan = [
    { content: 'Audit plan lifecycle', status: 'completed' as const },
    { content: 'Fix stale carryover', status: 'completed' as const },
  ]
  send({ sessionUpdate: 'plan', entries: settledPlan })
  expect((await bridge.detail(id)).plan).toEqual(settledPlan)
  await bridge.cancel(id)
  await settled(bridge, id)

  // Turn 2 starts: detail.plan clears immediately while Turn 1 retains its checklist.
  await bridge.prompt(id, 'endturn', rid())
  await until(
    bridge,
    id,
    detail =>
      detail.messages.filter(message => message.role === 'user').length === 2
      && detail.summary.status === 'running'
      && detail.messages.filter(message => message.role === 'tool').length === 4
      && detail.messages.some(message => message.role === 'tool' && message.state === 'running'),
  )
  const send2 = agentOf(bridge, id)
  const turn2Start = await bridge.detail(id)
  expect(turn2Start.plan).toBeUndefined()
  const usersAtStart = turn2Start.messages.filter(message => message.role === 'user')
  expect(usersAtStart[0]!.turn?.plan).toEqual(settledPlan)
  expect(usersAtStart[1]!.turn?.plan).toBeUndefined()

  // A passive echo of Turn 1's identical already-completed checklist must not pollute Turn 2 or bump revision.
  const cursorBeforeEcho = turn2Start.cursor
  send2({ sessionUpdate: 'plan', entries: settledPlan })
  await sleep(30)
  const afterEcho = await bridge.detail(id)
  expect(afterEcho.cursor).toBe(cursorBeforeEcho)
  expect(afterEcho.plan).toBeUndefined()
  expect(afterEcho.messages.filter(message => message.role === 'user')[1]!.turn?.plan).toBeUndefined()

  // A genuine new active plan in Turn 2 is recorded on Turn 2 while Turn 1's plan stays intact.
  const nextPlan = [
    { content: 'Polish animations', status: 'in_progress' as const },
    { content: 'Verify iOS and PC', status: 'pending' as const },
  ]
  send2({ sessionUpdate: 'plan', entries: nextPlan })
  const afterNewPlan = await bridge.detail(id)
  expect(afterNewPlan.plan).toEqual(nextPlan)
  const usersAfterNewPlan = afterNewPlan.messages.filter(message => message.role === 'user')
  expect(usersAfterNewPlan[0]!.turn?.plan).toEqual(settledPlan)
  expect(usersAfterNewPlan[1]!.turn?.plan).toEqual(nextPlan)

  await bridge.cancel(id)
  await settled(bridge, id)

  // Turn 3 with no plan clears detail.plan again, and a stale persisted task.plan on disk is hidden on reload.
  await bridge.prompt(id, 'echo plain follow-up', rid())
  const afterTurn3 = await settled(bridge, id)
  expect(afterTurn3.plan).toBeUndefined()
  expect(afterTurn3.messages.filter(message => message.role === 'user').map(message => message.turn?.plan)).toEqual([
    settledPlan,
    nextPlan,
    undefined,
  ])

  await bridge.close()
  const store = createAcpStore(dataDir)
  try {
    const state = await store.load()
    state.tasks[id]!.plan = nextPlan
    await store.commit(state, id)
  } finally {
    await store.close()
  }
  const reopened = await activate(
    createAcpAgentPlugin({ id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE_ACP_AGENT], enabled: true, env: {} }, FAST),
  )
  const restoredBridge = reopened.create({
    dataDir,
    workspaceRoot: dataDir,
    tmpRoot: dataDir,
    providerId: 'unused',
    registry: {
      acquire() {
        throw new Error('ACP sessions do not lease Host providers')
      },
    },
    securityEvent: () => {},
  })
  cleanups.push(() => restoredBridge.close())
  await restoredBridge.start()
  const restored = await restoredBridge.detail(id)
  expect(restored.plan).toBeUndefined()
  expect(restored.messages.filter(message => message.role === 'user')[1]!.turn?.plan).toEqual(nextPlan)
})

it("batches a running call's output and records a settled call at once", async () => {
  const { bridge, id, stored } = await running()
  const send = agentOf(bridge, id)
  let notices = 0
  cleanups.push(bridge.subscribe(sessionId => void (sessionId === id && notices++)))
  const before = await bridge.detail(id)
  for (let line = 0; line < 20; line++) send(printed(`line ${line}`))
  expect(notices).toBe(0)
  expect((await bridge.detail(id)).cursor).toBe(before.cursor)
  // One notice for the batch, with the last output in the row.
  await vi.waitFor(() => expect(notices).toBe(1))
  const batched = await bridge.detail(id)
  expect(batched.cursor).toBe(before.cursor + 1)
  expect(toolRow(batched)?.tool?.output).toBe('line 19')
  // Output alone is written later than other changes.
  await sleep(500)
  expect(await stored()).not.toContain('line 19')
  // A settled call is announced and written without waiting, with its final output and nothing older after it.
  send(printed('line 20'))
  send(printed('all done', 'completed'))
  expect(notices).toBe(2)
  expect(toolRow(await bridge.detail(id))).toMatchObject({ state: 'completed', tool: { output: 'all done' } })
  await vi.waitFor(async () => expect(await stored()).toContain('all done'), { timeout: 1_000 })
  // The output that was waiting went with it: nothing more is announced.
  await sleep(300)
  expect(notices).toBe(2)
  expect(toolRow(await bridge.detail(id))).toMatchObject({ state: 'completed', tool: { output: 'all done' } })
})

it('renews a long output less often, and a short one printed meanwhile as soon as ever', async () => {
  const { bridge, id } = await running()
  const send = agentOf(bridge, id)
  send({ sessionUpdate: 'tool_call_update', toolCallId: 'call_2', status: 'in_progress' })
  let notices = 0
  cleanups.push(bridge.subscribe(sessionId => void (sessionId === id && notices++)))
  const long = (line: string) => printed(line.repeat(TOOL_TEXT_LIMIT))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  try {
    for (let line = 0; line < 9; line++) {
      send(long(String(line)))
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(notices).toBe(0)
    await vi.advanceTimersByTimeAsync(100)
    expect(notices).toBe(1)
    expect(toolRow(await bridge.detail(id))?.tool?.output).toBe('8'.repeat(TOOL_TEXT_LIMIT))
    send(long('9'))
    send({ ...printed('short'), toolCallId: 'call_2' })
    await vi.advanceTimersByTimeAsync(125)
    expect(notices).toBe(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(notices).toBe(2)
  } finally {
    vi.useRealTimers()
  }
})

it("keeps another session's output on its own write deadline when a prompt is sent and retried", async () => {
  const { bridge, dataDir, workspace } = await open()
  const sending = await start(bridge, workspace, 'echo ready')
  await settled(bridge, sending)
  const printing = await start(bridge, workspace, 'endturn')
  await until(bridge, printing, detail => toolRow(detail)?.state === 'running')
  const stored = () => storedText(dataDir)
  await vi.waitFor(async () => expect(await stored()).toContain('Long job'))

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    agentOf(bridge, printing)(printed('pending output from the other session'))
    await vi.advanceTimersByTimeAsync(125)
    expect(toolRow(await bridge.detail(printing))?.tool?.output).toBe('pending output from the other session')

    const requestId = rid()
    await bridge.prompt(sending, 'echo accepted', requestId)
    await bridge.prompt(sending, 'echo accepted', requestId)
    // Turn completion can append a newer version of the same user message to the log.
    const messages: Message[] = (await storedState(dataDir)).tasks[sending].messages
    expect(messages.filter(message => message.requestId === requestId)).toMatchObject([{ role: 'user', text: 'echo accepted' }])
    expect(await stored()).not.toContain('pending output from the other session')

    await vi.advanceTimersByTimeAsync(1_999)
    expect(await stored()).not.toContain('pending output from the other session')
    await vi.advanceTimersByTimeAsync(1)
    await vi.waitFor(async () => expect(await stored()).toContain('pending output from the other session'))
  } finally {
    vi.useRealTimers()
  }
})

it('batches two running calls printing in turn, and keeps showing the call the turn was on', async () => {
  const { bridge, id } = await running()
  const send = agentOf(bridge, id)
  // The queued call starts, as another kind of call: the turn now shows it, announced at once.
  send({ sessionUpdate: 'tool_call_update', toolCallId: 'call_2', kind: 'search', status: 'in_progress' })
  const before = await bridge.detail(id)
  expect(before.activity).toMatchObject({ phase: 'tool', toolName: 'search' })
  let notices = 0
  cleanups.push(bridge.subscribe(sessionId => void (sessionId === id && notices++)))
  for (let line = 0; line < 10; line++) {
    send(printed(`one ${line}`))
    send({ ...printed(`two ${line}`), toolCallId: 'call_2' })
  }
  expect(notices).toBe(0)
  expect((await bridge.detail(id)).cursor).toBe(before.cursor)
  await vi.waitFor(() => expect(notices).toBe(1))
  const batched = await bridge.detail(id)
  expect(batched.cursor).toBe(before.cursor + 1)
  expect(batched.activity).toEqual(before.activity)
  expect(batched.messages.filter(message => message.role === 'tool').map(message => message.tool?.output)).toEqual(['one 9', 'two 9'])
})

it('coalesces a synchronous burst of text and reasoning, and lets an immediate tool transition supersede the trailing notice', async () => {
  const { bridge, id } = await running()
  const send = agentOf(bridge, id)
  let notices = 0
  cleanups.push(
    bridge.subscribe(sessionId => {
      if (sessionId === id) notices++
    }),
  )
  const chunk = { sessionUpdate: 'agent_message_chunk', messageId: 'burst', content: { type: 'text', text: 'a' } }
  send({ ...chunk, sessionUpdate: 'agent_thought_chunk' })
  expect(notices).toBe(1)
  for (let i = 0; i < 1000; i++) send(chunk)
  await new Promise<void>(done => setImmediate(done))
  expect(notices).toBe(2)
  const live = await bridge.detail(id)
  expect(live).toMatchObject({ liveText: 'a'.repeat(1000), liveReasoning: 'a', liveMessageId: 'msg:burst' })
  send(chunk)
  send(chunk)
  send({ sessionUpdate: 'tool_call', toolCallId: 'new-tool', title: 'Second', status: 'in_progress' })
  expect(notices).toBe(4)
  await new Promise<void>(done => setImmediate(done))
  expect(notices).toBe(4)
  const after = await bridge.detail(id)
  expect(after.messages.find(row => row.id === live.liveMessageId)).toMatchObject({ text: 'a'.repeat(1002), state: 'completed' })
})

it('reports a running call alive without a new revision when its updates change nothing', async () => {
  const { bridge, id } = await running()
  const send = agentOf(bridge, id)
  let notices = 0
  cleanups.push(bridge.subscribe(sessionId => void (sessionId === id && notices++)))
  const before = await bridge.detail(id)
  for (let step = 0; step < 10; step++) send({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'in_progress' })
  expect(notices).toBe(0)
  await vi.waitFor(() => expect(notices).toBe(1))
  const after = await bridge.detail(id)
  expect(after.cursor).toBe(before.cursor)
  expect(after.lastOutputAt).toBeDefined()
})

it("batches a subagent's reply and its running call's output, and announces anything else at once", async () => {
  const { bridge, dataDir, workspace } = await open()
  const id = await start(bridge, workspace, 'delegate hang')
  const row = (detail: DriverTaskDetail) => detail.messages.find(message => message.subagent)!.subagent!
  await until(bridge, id, detail => row(detail).steps.some(step => step.role === 'tool' && step.state === 'running'))
  const say = agentOf(bridge, id, ':child')
  const chunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  let notices = 0
  cleanups.push(bridge.subscribe(sessionId => void (sessionId === id && notices++)))
  // Its first words after a call start a step, announced at once; more of them wait.
  say(chunk('checking'))
  expect(notices).toBe(1)
  const started = await bridge.detail(id)
  for (let word = 0; word < 20; word++) say(chunk(` ${word}`))
  expect(notices).toBe(1)
  expect((await bridge.detail(id)).cursor).toBe(started.cursor)
  await vi.waitFor(() => expect(notices).toBe(2))
  const words = Array.from({ length: 20 }, (_, word) => ` ${word}`).join('')
  expect(row(await bridge.detail(id)).steps.at(-1)?.text).toBe(`checking${words}`)
  // Its running call's output waits too; the call settling does not.
  for (let line = 0; line < 10; line++) say(printed(`line ${line}`))
  expect(notices).toBe(2)
  await vi.waitFor(() => expect(notices).toBe(3))
  say(printed('line 10'))
  say(printed('all passed', 'completed'))
  expect(notices).toBe(4)
  const call = (detail: DriverTaskDetail) => row(detail).steps.find(step => step.role === 'tool')
  expect(call(await bridge.detail(id))).toMatchObject({ state: 'completed', tool: { output: 'all passed' } })
  // A report of how it is doing is announced at once.
  say(chunk('done'))
  say(chunk(' here'))
  expect(notices).toBe(5)
  const lead = agentOf(bridge, id)
  const runs = (bridge as unknown as { runs: Map<string, { acpSessionId: string }> }).runs
  lead({ sessionUpdate: 'subagent_update', sessionId: `${runs.get(id)!.acpSessionId}:child`, description: 'Ran the tests' })
  expect(notices).toBe(6)
  // Words that were waiting when the turn ends are kept, in order.
  say(chunk(' and'))
  say(chunk(' stopped'))
  await bridge.cancel(id)
  const ended = await settled(bridge, id)
  expect(row(ended).steps.at(-1)?.text).toBe('done here and stopped')
  await vi.waitFor(async () => expect(await storedText(dataDir)).toContain('done here and stopped'))
})

/** A Codex wire in a turn, and the updates of its command `cmd-1`; `output` feeds that command one delta. */
async function codexCommand() {
  const root = await mkdtemp(join(tmpdir(), 'latch-batching-codex-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const updates: Array<{ status?: string; content?: Array<{ content?: { text?: string } }> }> = []
  const plans: unknown[] = []
  const wire = CodexWire.spawn(
    {
      command: process.execPath,
      args: [FAKE_CODEX_APP_SERVER],
      cwd: root,
      env: { PATH: process.env.PATH },
      maxLineBytes: 1 << 20,
      redact: text => text,
    },
    {
      request: async () => ({}),
      notification: (_method, params) => {
        const update = (
          params as { update?: { toolCallId?: string; sessionUpdate?: string; entries?: unknown } & (typeof updates)[number] }
        ).update
        if (update?.sessionUpdate === 'plan') plans.push(update.entries)
        if (update?.toolCallId === 'cmd-1') updates.push(update)
      },
      exit: () => {},
    },
  )
  cleanups.push(async () => {
    await wire.stop('kill', 100)
  })
  await wire.request('initialize', {}, 5_000)
  const opened = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }
  void wire.request('session/prompt', { sessionId: opened.sessionId, prompt: [{ type: 'text', text: 'sleep' }] }, 5_000).catch(() => {})
  const native = wire as unknown as {
    turn?: unknown
    threadId?: string
    onNotification(method: string, params: Record<string, unknown>): void
  }
  await vi.waitFor(() => expect(native.turn).toBeDefined())
  const output = (delta: string) =>
    native.onNotification('item/commandExecution/outputDelta', { threadId: native.threadId, itemId: 'cmd-1', delta })
  const texts = () => updates.map(update => update.content?.[0]?.content?.text ?? '')
  return { updates, output, texts, native, plans }
}

it('forwards a long Codex plan through its active step', async () => {
  const { native, plans } = await codexCommand()
  const plan = Array.from({ length: 250 }, (_, index) => ({ step: String(index), status: index === 249 ? 'inProgress' : 'completed' }))
  native.onNotification('turn/plan/updated', { threadId: native.threadId, plan })
  expect(plans.at(-1)).toHaveLength(plan.length)
  expect(plans.at(-1)).toContainEqual({ content: '249', status: 'in_progress', priority: 'medium' })
})

it("sends a command's output with secrets redacted, and both ends of it past the limit", async () => {
  const { updates, output } = await codexCommand()
  const secret = `lmg1.${'A'.repeat(43)}`
  const deltas = [
    `start ${secret.slice(0, 20)}`,
    `${secret.slice(20)} end\n`,
    'x'.repeat(TOOL_TEXT_LIMIT),
    `after ${secret}\n`,
    'more\n',
    'last\n',
  ]
  for (const delta of deltas) output(delta)
  // Every delta is still heard, as a running command; none carries the key.
  expect(updates).toHaveLength(deltas.length)
  for (const update of updates) expect(update.status).toBe('in_progress')
  const texts = updates.map(update => update.content?.[0]?.content?.text)
  for (const text of texts) expect(text ?? '').not.toContain(secret)
  expect(texts[1]).toContain('[redacted]')
  expect(Math.max(...texts.map(text => text!.length))).toBeLessThanOrEqual(TOOL_TEXT_LIMIT + 100)
  for (const text of texts) expect(text).toMatch(/^start /u)
  expect(texts.at(-1)).toMatch(/xafter \[redacted\]\nmore\nlast\n$/u)
})

it('masks a secret a command prints across deltas, inside it or at a line break, after lines already masked', async () => {
  const { output, texts } = await codexCommand()
  const secret = `lmg1.${'A'.repeat(43)}`
  const device = `ldc1.dev_${'D'.repeat(22)}.${'d'.repeat(43)}`
  const opaque = 'opaque-command-secret-' + 'Q'.repeat(8)
  setKnownSecrets('codex-output-test', [opaque])
  onTestFinished(() => setKnownSecrets('codex-output-test', []))
  for (const delta of [
    `first ${secret}\nsecond line\n`,
    `third ${secret.slice(0, 9)}`,
    `${secret.slice(9, 30)}`,
    `${secret.slice(30)} done\nprogress 1%\rprogress 2% ${opaque.slice(0, 10)}`,
    `${opaque.slice(10)}\nauthorization: Latch-Device`,
    '\n',
    `  ${device}\nlast`,
  ])
    output(delta)
  const shown = texts()
  // Until a secret is whole its start may show, as before; once it is, no text holds it.
  for (const text of shown) for (const whole of [secret, opaque, device]) expect(text).not.toContain(whole)
  expect(shown.at(-1)).toBe(
    'first [redacted]\nsecond line\nthird [redacted] done\nprogress 1%\rprogress 2% [redacted]\nauthorization: [redacted]\nlast',
  )
  // A known value that spans lines is masked whole, wherever the deltas cut it.
  setKnownSecrets('codex-output-lines-test', ['spans-one-line\nand-the-next'])
  onTestFinished(() => setKnownSecrets('codex-output-lines-test', []))
  output('\nspans-one-line\n')
  output('and-the-next end')
  expect(texts().at(-1)).toMatch(/\nlast\n\[redacted\] end$/u)
})

it('reuses frozen historical Message references in O(1) across metadata-only and tail updates in detail()', async () => {
  const { bridge, id } = await running()
  const send = agentOf(bridge, id)

  // Seed 120 completed tool rows to simulate a long session transcript.
  for (let i = 0; i < 120; i++) {
    send({ sessionUpdate: 'tool_call', toolCallId: `hist_${i}`, title: `Step ${i}`, kind: 'read', status: 'in_progress' })
    send({
      sessionUpdate: 'tool_call_update',
      toolCallId: `hist_${i}`,
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: `result-${i}` } }],
    })
  }
  const baseline = await bridge.detail(id)
  expect(baseline.messages.length).toBeGreaterThanOrEqual(120)
  for (const row of baseline.messages) expect(Object.isFrozen(row)).toBe(true)

  // Pure metadata-only updates (commands, session info, cost-only usage) must NOT bump messagesRevisions and must
  // preserve every frozen historical Message reference in O(1).
  const msgRevBefore = (bridge as unknown as { messagesRevisions: Map<string, number> }).messagesRevisions.get(id)
  send({
    sessionUpdate: 'available_commands_update',
    availableCommands: [{ name: 'test', description: 'Run tests' }],
  })
  send({ sessionUpdate: 'session_info_update', title: 'Renamed session' })
  send({ sessionUpdate: 'usage_update', cost: { amount: 0.02, currency: 'USD' } })
  const msgRevAfterMeta = (bridge as unknown as { messagesRevisions: Map<string, number> }).messagesRevisions.get(id)
  expect(msgRevAfterMeta).toBe(msgRevBefore)
  const afterMeta = await bridge.detail(id)
  expect(afterMeta.summary.title).toBe('Renamed session')
  expect(afterMeta.commands).toEqual([{ name: 'test', description: 'Run tests' }])
  expect(afterMeta.usageReport?.cost).toEqual({ amount: 0.02, currency: 'USD' })
  expect(afterMeta.messages.length).toBe(baseline.messages.length)
  for (let i = 0; i < baseline.messages.length; i++) expect(afterMeta.messages[i]).toBe(baseline.messages[i])

  // Context usage update annotates the active user prompt at index 0 while preserving all 120+ historical rows.
  send({ sessionUpdate: 'usage_update', used: 4200, size: 128000 })
  const afterUsage = await bridge.detail(id)
  expect(afterUsage.usageReport).toMatchObject({ contextUsed: 4200, contextSize: 128000, cost: { amount: 0.02, currency: 'USD' } })
  expect(afterUsage.messages.length).toBe(baseline.messages.length)
  for (let i = 1; i < baseline.messages.length; i++) expect(afterUsage.messages[i]).toBe(baseline.messages[i])

  // A tail tool update re-freezes ONLY the changed tail row while preserving every earlier frozen Message reference.
  send({ sessionUpdate: 'tool_call', toolCallId: 'tail_call', title: 'Tail', kind: 'execute', status: 'in_progress' })
  const withTail = await bridge.detail(id)
  expect(withTail.messages.length).toBe(afterUsage.messages.length + 1)
  for (let i = 0; i < afterUsage.messages.length; i++) expect(withTail.messages[i]).toBe(afterUsage.messages[i])

  send({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tail_call',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'tail done' } }],
  })
  const afterTail = await bridge.detail(id)
  expect(afterTail.messages.length).toBe(withTail.messages.length)
  for (let i = 0; i < withTail.messages.length - 1; i++) expect(afterTail.messages[i]).toBe(withTail.messages[i])
  expect(afterTail.messages.at(-1)).not.toBe(withTail.messages.at(-1))
  expect(afterTail.messages.at(-1)).toMatchObject({ state: 'completed', tool: { output: 'tail done' } })
  expect(Object.isFrozen(afterTail.messages.at(-1))).toBe(true)

  // Cancelling settles cleanly and never serves stale cached messages.
  await bridge.cancel(id)
  const ended = await settled(bridge, id)
  expect(ended.messages.some(m => m.tool?.output === 'tail done')).toBe(true)
  for (const row of ended.messages) expect(Object.isFrozen(row)).toBe(true)
})

/** Deep-frozen, checked rather than assumed. */
function frozenThroughout(value: unknown): boolean {
  return typeof value !== 'object' || value === null || (Object.isFrozen(value) && Object.values(value).every(frozenThroughout))
}

it('shows the rows it stores: the first read of a loaded session copies none, and none can be changed through it', async () => {
  const { bridge, workspace, reopen } = await open(true)
  const id = await start(bridge, workspace, 'tool allow')
  await until(bridge, id, detail => detail.approvals.length > 0 || detail.summary.status !== 'running')
  await bridge.cancel(id)
  const saved = await settled(bridge, id)
  await bridge.close()
  const again = await reopen()
  const stored = (again as unknown as { state: { tasks: Record<string, { messages: Message[] }> } }).state.tasks[id]!.messages
  const loaded = [...stored]
  const clone = vi.spyOn(globalThis, 'structuredClone')
  onTestFinished(() => clone.mockRestore())
  const detail = await again.detail(id)
  const copied = clone.mock.calls.filter(([value]) => loaded.includes(value as Message))
  clone.mockRestore()
  expect(copied).toHaveLength(0)
  expect(detail.messages).toEqual(saved.messages)
  expect(detail.messages.length).toBeGreaterThan(1)
  detail.messages.forEach((message, index) => {
    expect(message).toBe(loaded[index])
    expect(stored[index]).toBe(message)
    expect(frozenThroughout(message)).toBe(true)
  })
  expect(() => (detail.messages[0]!.text = 'changed by a reader')).toThrow(TypeError)
  expect(() => detail.messages.push(detail.messages[0]!)).toThrow(TypeError)
  expect(await again.detail(id)).toMatchObject({ messages: saved.messages })
})

it('copies an edited row and leaves what a reader holds, its other rows and the other steps of a subagent as they are', async () => {
  const { bridge, id } = await running()
  const lead = agentOf(bridge, id)
  const sub = agentOf(bridge, id, ':child')
  const { runs } = bridge as unknown as { runs: Map<string, { acpSessionId?: string }> }
  lead({ sessionUpdate: 'subagent_update', sessionId: `${runs.get(id)!.acpSessionId}:child`, title: 'worker', state: { state: 'running' } })
  for (const call of ['a', 'b'])
    sub({ sessionUpdate: 'tool_call', toolCallId: call, title: `Step ${call}`, kind: 'read', status: 'in_progress', content: [] })
  const before = await until(bridge, id, detail => detail.messages.some(message => message.subagent?.steps.length === 2))
  const held = structuredClone(before.messages)
  const at = before.messages.findIndex(message => message.subagent)
  sub({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'b',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'done' } }],
  })
  const after = await until(bridge, id, detail => detail.messages[at]?.subagent?.steps[1]?.state === 'completed')
  expect(before.messages).toEqual(held)
  expect(after.messages[at]).not.toBe(before.messages[at])
  before.messages.forEach((message, index) => index !== at && expect(after.messages[index]).toBe(message))
  const steps = (detail: DriverTaskDetail) => detail.messages[at]!.subagent!.steps
  expect(steps(after)[0]).toBe(steps(before)[0])
  expect(steps(after)[1]).not.toBe(steps(before)[1])
  // An edit that ends where it began is no change to a reader.
  sub({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed' })
  lead({ sessionUpdate: 'session_info_update', title: 'Renamed' })
  const renamed = await until(bridge, id, detail => detail.summary.title === 'Renamed')
  renamed.messages.forEach((message, index) => expect(message).toBe(after.messages[index]))
  for (const message of renamed.messages) expect(frozenThroughout(message)).toBe(true)
})

it('marks a subagent that can be stopped on a copy: the stored row stays as it was, and so does the mark between reads', async () => {
  const { bridge, id, stored } = await running()
  const lead = agentOf(bridge, id)
  const { runs, state } = bridge as unknown as {
    runs: Map<string, { acpSessionId?: string }>
    state: { tasks: Record<string, { messages: Message[] }> }
  }
  lead({
    sessionUpdate: 'subagent_update',
    sessionId: `${runs.get(id)!.acpSessionId}:child`,
    title: 'worker',
    state: { state: 'running' },
    capabilities: { cancel: {} },
  })
  const worker = (messages: readonly Message[]) => messages.find(message => message.subagent)
  const first = await until(bridge, id, detail => worker(detail.messages)?.subagent?.stoppable === true)
  expect(worker(state.tasks[id]!.messages)?.subagent).not.toHaveProperty('stoppable')
  lead({ sessionUpdate: 'usage_update', used: 100, size: 1000 })
  const second = await until(bridge, id, detail => detail.usageReport?.contextUsed === 100)
  expect(worker(second.messages)).toBe(worker(first.messages))
  await bridge.cancelSubagent!(id, worker(first.messages)!.id)
  const stopping = worker((await bridge.detail(id)).messages)!
  expect(stopping.subagent).toMatchObject({ stopping: true })
  expect(stopping.subagent).not.toHaveProperty('stoppable')
  expect(worker(first.messages)!.subagent).toMatchObject({ stoppable: true })
  await vi.waitFor(async () => expect(await stored()).toContain('"worker"'))
  expect(await stored()).not.toMatch(/"stoppable"|"stopping"/u)
})

it('reads the head and the named rows of a running session as its detail shows them, a stoppable subagent included', async () => {
  const { bridge, id } = await running()
  const lead = agentOf(bridge, id)
  const sub = agentOf(bridge, id, ':child')
  const { runs, state, rowSnapshots } = bridge as unknown as {
    runs: Map<string, { acpSessionId?: string }>
    state: { tasks: Record<string, { messages: Message[] }> }
    rowSnapshots: { get(id: string): unknown }
  }
  lead({
    sessionUpdate: 'subagent_update',
    sessionId: `${runs.get(id)!.acpSessionId}:child`,
    title: 'worker',
    state: { state: 'running' },
    capabilities: { cancel: {} },
  })
  sub({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Step', kind: 'read', status: 'in_progress', content: [] })
  lead({ sessionUpdate: 'plan', entries: [{ content: 'Look', priority: 'medium', status: 'in_progress' }] })
  const worker = (rows: readonly Message[]) => rows.find(message => message.subagent)!
  await until(bridge, id, ({ messages, plan }) => !!plan && worker(messages)?.subagent?.stoppable === true)
  // Settled in the store: what the batching still holds back would announce itself between two reads.
  await vi.waitFor(async () => {
    const { before, after, expected } = await narrowReads(bridge, id)
    expect(before).toEqual(expected)
    expect(after).toEqual(expected)
  })
  const { detail } = await narrowReads(bridge, id)
  expect(detail.plan).toHaveLength(1)
  expect(worker(detail.messages).subagent).toMatchObject({ stoppable: true })

  // Output that waits to be announced (`OUTPUT_NOTIFY_MS`) is in neither read yet.
  lead(printed('first line'))
  await until(bridge, id, item => toolRow(item)?.tool?.output === 'first line')
  lead(printed('second line'))
  lead(printed('third line'))
  const lagging = await bridge.taskRows!(id, 'last-turn')
  const whole = await bridge.detail(id)
  expect(lagging.rows.map(({ message }) => message)).toEqual(whole.messages)

  // An edited row read alone is the object the whole read then shows, and an edit that changed nothing makes no new one.
  const snapshot = rowSnapshots.get(id)
  const at = whole.messages.findIndex(message => message.role === 'user')
  state.tasks[id]!.messages[at] = structuredClone(state.tasks[id]!.messages[at]!)
  ;(bridge as unknown as { dirtyMessages(id: string): void }).dirtyMessages(id)
  const { rows } = await bridge.taskRows!(id, 'first-user')
  expect(rows).toEqual([{ index: at, message: whole.messages[at] }])
  expect(rows[0]!.message).toBe(whole.messages[at])
  expect(rowSnapshots.get(id)).toBe(snapshot)
  expect((await bridge.detail(id)).messages[at]).toBe(whole.messages[at])
})

it('leaves what is kept of an open session alone when every other one is read narrowly', async () => {
  const { bridge, workspace } = await open()
  const id = await start(bridge, workspace, 'echo one')
  const { messages } = await settled(bridge, id)
  const { state, detailStaticCache, rowSnapshots } = bridge as unknown as {
    state: { tasks: Record<string, { summary: { id: string }; messages: Message[] }> }
    detailStaticCache: Map<string, unknown>
    rowSnapshots: { sessions(): Iterable<string> }
  }
  for (let index = 0; index < 200; index++) {
    const other = structuredClone(state.tasks[id]!)
    other.summary.id = `other-${index}`
    if (index === 0) other.messages = []
    state.tasks[other.summary.id] = other
  }
  for (const other of Object.keys(state.tasks)) {
    await bridge.taskHead!(other)
    for (const selection of ['last-turn', 'first-user', 'inputs', 'spoken'] as const) await bridge.taskRows!(other, selection)
  }
  expect([...detailStaticCache.keys()]).toEqual([id])
  expect([...rowSnapshots.sessions()]).toEqual([id])
  expect((await bridge.detail(id)).messages).toBe(messages)
  const empty = await narrowReads(bridge, 'other-0')
  expect(empty.detail.messages).toEqual([])
  expect(empty.before).toEqual(empty.expected)
  expect(empty.after).toEqual(empty.expected)
  await expect(bridge.taskHead!('__proto__')).rejects.toMatchObject({ code: 'task-not-found' })
  await expect(bridge.taskRows!('missing', 'inputs')).rejects.toMatchObject({ code: 'task-not-found' })
})
