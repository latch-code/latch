import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { HarnessTurnRecord } from '@latch-code/sdk'
import type { LogEvent } from '../src/index.ts'
import { createAcpStore } from '../src/store.ts'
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
