import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { HarnessTurnRecord } from '@latch-code/sdk'
import type { LogEvent } from '../src/index.ts'
import { createAcpStore } from '../src/store.ts'
import { AgentProcess, setBacklogWarnMs, setWriteQueueLimit, type WriteBacklog } from '../src/wires/process.ts'
import { fakeAgent, settled, until } from './helpers/fake-bridge.ts'

// What the driver says in the owner's log about the ordinary life of a process and a turn: one sentence for a person,
// and beside it an event whose fields are IDs of Latch's own, numbers, booleans and words from fixed lists.

const SECRET = 'log-secret-value-0123456789'

it('names what the line about a process that ended is about, beside the sentence', async () => {
  const fixture = await fakeAgent({ FAKE_SECRET: SECRET })
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'crash')
  await settled(bridge, sessionId)
  const line = fixture.diagnostics.find(text => text.includes('的进程结束'))!
  // The sentence is the one the log had: who, how it ended, and the redacted end of its stderr.
  expect(line).toContain(`Harness fake 会话 ${sessionId} 的进程结束（退出码 3）`)
  expect(line).toContain('fatal: token=[redacted]')
  expect(line).not.toContain(SECRET)
  expect(fixture.events.filter(event => event.name === 'process-exit')).toEqual([
    { name: 'process-exit', harness: 'fake', session: sessionId, reason: 'exited', code: 3, initialized: true, noise: 0 },
  ])
})

/** The Host's clock as a test moves it: nothing in the driver advances it, so every duration is what the test made it. */
function steppedClock(start = Date.parse('2026-12-01T00:00:00.000Z')) {
  let now = start
  return { clock: () => now, advance: (ms: number) => void (now += ms) }
}

const lifecycle = (events: LogEvent[]) => events.map(event => event.name)

it('says an ordinary first turn in four lines, a later one in one, and the end of the process once', async () => {
  const fixture = await fakeAgent()
  const time = steppedClock()
  const bridge = await fixture.open({ clock: time.clock })
  const sessionId = await fixture.start(bridge, 'echo hello')
  await settled(bridge, sessionId)
  const about = { harness: 'fake', session: sessionId }
  expect(fixture.events).toEqual([
    { name: 'process-start', ...about, purpose: 'turn' },
    { name: 'handshake', ...about, ms: 0, protocolVersion: 1, noise: 0 },
    { name: 'session-open', ...about, how: 'new', ms: 0 },
    {
      name: 'turn-end',
      ...about,
      outcome: 'completed',
      totalMs: 0,
      activeMs: 0,
      waitMs: 0,
      firstOutputMs: 0,
      toolCalls: 0,
      approvals: 0,
      noise: 0,
    },
  ])
  // One sentence each, in the words of the lines about a process's end, and nothing of what was asked or answered.
  expect(fixture.diagnostics).toHaveLength(4)
  for (const line of fixture.diagnostics) {
    expect(line.startsWith(`Harness fake 会话 ${sessionId} `)).toBe(true)
    expect(line).not.toContain('\n')
    expect(line).not.toContain('hello')
  }

  // The same process takes the next turn: only its end is said, with the calls it made.
  await fixture.prompt(bridge, sessionId, 'tool')
  await settled(bridge, sessionId)
  expect(fixture.events.slice(4)).toEqual([expect.objectContaining({ name: 'turn-end', outcome: 'completed', toolCalls: 1, approvals: 0 })])
  expect(fixture.diagnostics.at(-1)).not.toContain('a.txt')

  await bridge.close()
  expect(fixture.events.slice(5)).toEqual([{ name: 'process-exit', ...about, reason: 'stop', code: 0, initialized: true, noise: 0 }])
  expect(fixture.diagnostics.at(-1)).toBe(`Harness fake 会话 ${sessionId} 的进程结束（退出码 0）。`)
})

it('says an ask once, when it closes, with how long it waited by the Host’s clock', async () => {
  const fixture = await fakeAgent()
  const time = steppedClock()
  const bridge = await fixture.open({ clock: time.clock })
  const sessionId = await fixture.start(bridge, 'permission')
  const waiting = await until(bridge, sessionId, detail => detail.approvals.length === 1)
  // Nothing is said while it waits.
  expect(lifecycle(fixture.events)).toEqual(['process-start', 'handshake', 'session-open'])
  time.advance(1_500)
  await bridge.decide(waiting.approvals[0]!.id, 'allow')
  await settled(bridge, sessionId)
  const about = { harness: 'fake', session: sessionId }
  expect(fixture.events.slice(3)).toEqual([
    { name: 'approval', ...about, kind: 'execute', result: 'allowed', waitMs: 1_500 },
    {
      name: 'turn-end',
      ...about,
      outcome: 'completed',
      totalMs: 1_500,
      activeMs: 0,
      waitMs: 1_500,
      firstOutputMs: 0,
      toolCalls: 1,
      approvals: 1,
      noise: 0,
    },
  ])
  // The line names the kind of call and never what it would run.
  const line = fixture.diagnostics.find(text => text.includes('审批结束'))!
  expect(line).toContain('execute，已允许；等待 1500 毫秒')
  expect(line).not.toContain('Run ls')
})

it('says that an ask ended with its process, and how the turn then ended', async () => {
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'ask-die')
  await settled(bridge, sessionId)
  expect(fixture.events.find(event => event.name === 'approval')).toMatchObject({ result: 'process-ended' })
  expect(fixture.events.find(event => event.name === 'turn-end')).toMatchObject({
    outcome: 'interrupted',
    end: 'process-exited',
    approvals: 1,
  })
  expect(fixture.events.filter(event => event.name === 'process-exit')).toHaveLength(1)
})

it('carries nothing in an event but Latch’s own IDs, numbers, booleans and words from its lists', async () => {
  const fixture = await fakeAgent({ FAKE_ACP_STARTUP_NOISE: '1' })
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'permission')
  const waiting = await until(bridge, sessionId, detail => detail.approvals.length === 1)
  await bridge.decide(waiting.approvals[0]!.id, 'reject')
  await settled(bridge, sessionId)
  await fixture.prompt(bridge, sessionId, 'crash')
  await settled(bridge, sessionId)
  const names = ['process-start', 'handshake', 'session-open', 'turn-end', 'approval', 'process-exit']
  const words = new Set([...names, 'turn', 'new', 'completed', 'interrupted', 'process-exited', 'execute', 'rejected', 'exited'])
  expect(lifecycle(fixture.events)).toEqual(expect.arrayContaining(['approval', 'turn-end', 'process-exit']))
  for (const event of fixture.events) {
    for (const [field, value] of Object.entries(event)) {
      if (field === 'harness') expect(value).toBe('fake')
      else if (field === 'session') expect(value).toBe(sessionId)
      else if (typeof value === 'string') expect(words.has(value), `${event.name}.${field} = ${value}`).toBe(true)
      else expect(['number', 'boolean'], `${event.name}.${field}`).toContain(typeof value)
    }
  }
  // The line the agent wrote before it spoke the protocol is counted, in the handshake's line and after.
  expect(fixture.events.find(event => event.name === 'handshake')).toMatchObject({ noise: 1 })
})

it('sums up once what a start recovered from a Host that stopped mid-turn, and says nothing when there was nothing', async () => {
  const fixture = await fakeAgent()
  const first = await fixture.open()
  const sessionId = await fixture.start(first, 'echo one')
  await settled(first, sessionId)
  await first.close()
  expect(lifecycle(fixture.events)).not.toContain('recovery')

  // As a Host killed mid-turn leaves a session: still running, a call under way, a subagent at work, a reply half written.
  const at = '2026-12-01T00:00:00.000Z'
  const store = createAcpStore(fixture.dataDir)
  const state = await store.load()
  const task = state.tasks[sessionId]!
  task.summary.status = 'running'
  task.messages.push(
    {
      id: 'tool:9:call_1',
      role: 'tool',
      text: '',
      toolName: 'execute',
      state: 'running',
      createdAt: at,
      tool: { title: 'job', kind: 'execute' },
    },
    {
      id: 'tool:9:agent',
      role: 'tool',
      text: '',
      toolName: 'subagent',
      state: 'running',
      createdAt: at,
      subagent: { title: 'helper', observability: 'streamed', status: 'running', steps: [] },
    },
  )
  task.acp.liveDraft = { id: 'draft-1', text: 'half a reply', reasoning: '', createdAt: at }
  await store.write(state, { sessions: new Set([sessionId]), header: false })
  await store.close()

  const before = fixture.events.length
  const second = await fixture.open()
  expect(fixture.events.slice(before)).toEqual([
    { name: 'recovery', harness: 'fake', interrupted: 1, unknownTools: 1, drafts: 1, subagents: 1 },
  ])
  expect(fixture.diagnostics.at(-1)).toContain('1 个会话标为已中断')
  expect(fixture.diagnostics.at(-1)).not.toContain('half a reply')
  await second.close()
  // What was recovered is on record: the next start finds nothing to say.
  await fixture.open()
  expect(fixture.events.filter(event => event.name === 'recovery')).toHaveLength(1)
})

it('puts the handshake’s time and the time to the first output on the record of the turn that waited for them', async () => {
  const fixture = await fakeAgent()
  // A clock that moves only with what the agent has been sent, as its own log shows it: 250 ms once it has `initialize`,
  // 400 more once it has the prompt. Nothing of the computer's real time is in what the driver then reports.
  const base = Date.parse('2026-12-01T00:00:00.000Z')
  const got = (method: string) => {
    try {
      return readFileSync(join(fixture.root, 'agent.log'), 'utf8').includes(`"method":"${method}"`)
    } catch {
      return false
    }
  }
  const clock = () => base + (got('initialize') ? 250 : 0) + (got('session/prompt') ? 400 : 0)
  const turns: HarnessTurnRecord[] = []
  const bridge = await fixture.open({ clock, turnEnded: turn => void turns.push(turn) })
  const sessionId = await fixture.start(bridge, 'echo hello')
  await settled(bridge, sessionId)
  await vi.waitFor(() => expect(turns).toHaveLength(1))
  expect(turns[0]).toMatchObject({ sessionId, handshakeMs: 250, firstOutputMs: 650, activeMs: 650 })
  expect(fixture.events.find(event => event.name === 'handshake')).toMatchObject({ ms: 250 })
  expect(fixture.events.find(event => event.name === 'turn-end')).toMatchObject({ firstOutputMs: 650, totalMs: 650 })

  // The next turn finds the process running: it waited for no handshake, and its first output is its own.
  await fixture.prompt(bridge, sessionId, 'echo again')
  await settled(bridge, sessionId)
  await vi.waitFor(() => expect(turns).toHaveLength(2))
  expect(turns[1]).toMatchObject({ sessionId, firstOutputMs: 0 })
  expect(turns[1]).not.toHaveProperty('handshakeMs')
})

it('leaves the time to the first output off a turn that showed nothing', async () => {
  const fixture = await fakeAgent()
  const turns: HarnessTurnRecord[] = []
  const bridge = await fixture.open({ turnEnded: turn => void turns.push(turn) })
  const sessionId = await fixture.start(bridge, 'refuse')
  await settled(bridge, sessionId)
  await vi.waitFor(() => expect(turns).toHaveLength(1))
  expect(turns[0]).not.toHaveProperty('firstOutputMs')
  expect(fixture.events.find(event => event.name === 'turn-end')).not.toHaveProperty('firstOutputMs')
  expect(fixture.diagnostics.find(line => line.includes('一轮结束'))).toContain('没有输出')
})

afterEach(() => {
  setWriteQueueLimit(undefined)
  setBacklogWarnMs(undefined)
})

it('warns once that an agent reads slowly, long before the limit ends it, and says at its end how much was waiting', async () => {
  // The real limit is 64 MiB, and the warning comes at a quarter of it; the rest is the same path.
  setWriteQueueLimit(32 * 1024)
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'deaf')
  await settled(bridge, sessionId)
  await vi.waitFor(() => expect(fixture.events.some(event => event.name === 'process-exit')).toBe(true))
  const about = { harness: 'fake', session: sessionId }
  const warnings = fixture.events.filter(event => event.name === 'write-backlog')
  expect(warnings).toEqual([
    { name: 'write-backlog', ...about, queued: expect.any(Number), limit: 32 * 1024, blockedMs: expect.any(Number) },
  ])
  const [warning] = warnings as Array<Extract<LogEvent, { name: 'write-backlog' }>>
  // Said when the pile passed a quarter of the limit, not when it was already too late.
  expect(warning!.queued).toBeGreaterThan(8 * 1024)
  expect(warning!.queued).toBeLessThan(16 * 1024)
  const names = lifecycle(fixture.events)
  expect(names.indexOf('write-backlog')).toBeLessThan(names.indexOf('process-exit'))
  const exit = fixture.events.find(event => event.name === 'process-exit') as Extract<LogEvent, { name: 'process-exit' }>
  expect(exit).toMatchObject({ ...about, reason: 'stalled' })
  expect(exit.queuedMax).toBeGreaterThan(32 * 1024)
  expect(fixture.diagnostics.find(line => line.includes('读得慢'))).toContain('上限 32768')
  expect(fixture.diagnostics.find(line => line.includes('的进程结束'))).toContain(`当时有 ${exit.queuedMax} 个字符等它读走`)
})

/** A process that reads nothing until told to on stdout's side: it starts reading after `holdMs`, and stops again for a line that says `hold`. */
const SLOW_READER = `
let seen = 0
const hold = ms => { process.stdin.pause(); setTimeout(() => process.stdin.resume(), ms) }
process.stdin.on('data', chunk => {
  const text = chunk.toString()
  seen += text.length
  if (text.includes('"hold"')) hold(Number(process.argv[1]))
  console.log(JSON.stringify({ seen }))
})
hold(Number(process.argv[1]))
`

it('reports a pile once while it lasts, and a new one only after the agent has read everything', async () => {
  setWriteQueueLimit(8 * 1024 * 1024)
  const piles: WriteBacklog[] = []
  let seen = 0
  const agent = AgentProcess.spawn(
    {
      command: process.execPath,
      args: ['-e', SLOW_READER, '400'],
      cwd: process.cwd(),
      env: {},
      maxLineBytes: 1024 * 1024,
      redact: text => text,
      backlog: waiting => void piles.push(waiting),
    },
    { record: row => void (seen = Math.max(seen, Number(row.seen))), closed() {} },
  )
  onTestFinished(async () => void (await agent.stop('kill', 0)))
  const line = { pad: 'x'.repeat(1000) }
  const size = JSON.stringify(line).length + 1
  // Three megabytes while it reads nothing: past a quarter of the limit, and far from the limit itself.
  for (let index = 0; index < 3000; index++) agent.write(line)
  expect(piles).toHaveLength(1)
  expect(piles[0]!.queued).toBeGreaterThan(2 * 1024 * 1024)
  expect(piles[0]!.limit).toBe(8 * 1024 * 1024)
  await vi.waitFor(() => expect(seen).toBe(3000 * size), { timeout: 10_000, interval: 10 })
  // Nothing more was said while that pile went down.
  expect(piles).toHaveLength(1)

  // It stops reading again, and what piles up now is a new pile.
  const hold = { hold: true }
  agent.write(hold)
  await vi.waitFor(() => expect(seen).toBe(3000 * size + JSON.stringify(hold).length + 1), { timeout: 5_000, interval: 5 })
  for (let index = 0; index < 3000; index++) agent.write(line)
  expect(piles).toHaveLength(2)
  await vi.waitFor(() => expect(seen).toBe(6000 * size + JSON.stringify(hold).length + 1), { timeout: 10_000, interval: 10 })
  const exit = await agent.stop('stop', 2_000)
  expect(exit.queuedMax).toBeGreaterThan(2 * 1024 * 1024)
  expect(exit).not.toHaveProperty('reason', 'stalled')
})

it('reports a queue that has been held up for long even when little waits in it', async () => {
  setBacklogWarnMs(50)
  // The time a queue is held up is read from `performance.now()`. This test moves that clock itself, so how long the
  // writes below take on a busy machine decides nothing; the timers of the process and of the test stay real.
  vi.useFakeTimers({ toFake: ['performance'] })
  onTestFinished(() => void vi.useRealTimers())
  const piles: WriteBacklog[] = []
  const agent = AgentProcess.spawn(
    {
      command: process.execPath,
      args: ['-e', SLOW_READER, '60000'],
      cwd: process.cwd(),
      env: {},
      maxLineBytes: 1024 * 1024,
      redact: text => text,
      backlog: waiting => void piles.push(waiting),
    },
    { record() {}, closed() {} },
  )
  onTestFinished(async () => void (await agent.stop('kill', 0)))
  // Enough to fill the pipe and stdin's own buffer, a small part of the 64 MiB the queue may hold.
  for (let index = 0; index < 400; index++) agent.write({ pad: 'x'.repeat(1000) })
  // Held up, for no time at all yet and with little waiting: nothing to say.
  expect(piles).toEqual([])
  vi.advanceTimersByTime(49)
  agent.write({ early: true })
  expect(piles).toEqual([])
  vi.advanceTimersByTime(1)
  agent.write({ late: true })
  expect(piles).toHaveLength(1)
  expect(piles[0]!.blockedMs).toBe(50)
  expect(piles[0]!.queued).toBeLessThan(1024 * 1024)
  // Said once for this hold-up, however much longer it lasts.
  vi.advanceTimersByTime(10_000)
  agent.write({ later: true })
  expect(piles).toHaveLength(1)
})

it('counts what its processes and turns did, for the Host to read without the log', async () => {
  setWriteQueueLimit(32 * 1024)
  const fixture = await fakeAgent({ FAKE_ACP_STARTUP_NOISE: '1' })
  const counters = () => fixture.driver.counters!()
  expect(counters()).toEqual({
    processStarts: 0,
    unexpectedExits: 0,
    handshakeTimeouts: 0,
    stalledExits: 0,
    noiseLines: 0,
    turns: { completed: 0, failed: 0, cancelled: 0, interrupted: 0 },
  })
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'echo one')
  await settled(bridge, sessionId)
  expect(counters()).toMatchObject({ processStarts: 1, unexpectedExits: 0, turns: { completed: 1, interrupted: 0 } })

  // It exits by itself mid-turn: an unexpected exit, an interrupted turn, and the line it wrote outside the protocol.
  await fixture.prompt(bridge, sessionId, 'crash')
  await settled(bridge, sessionId)
  expect(counters()).toMatchObject({
    processStarts: 1,
    unexpectedExits: 1,
    stalledExits: 0,
    noiseLines: 1,
    turns: { completed: 1, interrupted: 1 },
  })

  // Another session's process, ended by Latch for not reading: no unexpected exit.
  const deaf = await fixture.start(bridge, 'deaf')
  await settled(bridge, deaf)
  await vi.waitFor(() => expect(counters()).toMatchObject({ processStarts: 2, unexpectedExits: 1, stalledExits: 1 }))
  // Its own first line again, and whatever it was cut off in the middle of.
  expect(counters().noiseLines).toBeGreaterThanOrEqual(2)
  expect(counters().turns).toEqual({ completed: 1, failed: 0, cancelled: 0, interrupted: 2 })
  // What a caller is handed is its own copy.
  counters().turns.completed = 99
  expect(counters().turns.completed).toBe(1)
})

it('counts a start refused because the agent did not answer its handshake in time', async () => {
  const fixture = await fakeAgent({ FAKE_ACP_INIT_SILENT: '1' }, { handshakeTimeoutMs: 200 })
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'echo one')
  await settled(bridge, sessionId)
  expect(fixture.driver.counters!()).toMatchObject({
    processStarts: 1,
    handshakeTimeouts: 1,
    unexpectedExits: 0,
    turns: { completed: 0, failed: 1 },
  })
  // The process was started and ended, and never finished its handshake: no line says it did.
  expect(lifecycle(fixture.events)).not.toContain('handshake')
  await vi.waitFor(() => expect(fixture.events.find(event => event.name === 'process-exit')).toMatchObject({ initialized: false }))
})
