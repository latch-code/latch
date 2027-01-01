import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DriverTaskDetail } from '@latch-code/protocol'
import type { Bridge } from '@latch-code/sdk'
import { codebuddyDialect } from '../src/wires/dialects/codebuddy.ts'
import { codebuddyProfile } from '../src/profiles/codebuddy.ts'
import { RPC, RpcError } from '../src/protocol.ts'
import { RequestTimeout } from '../src/wires/process.ts'
import { dialectIo } from './helpers/dialect-io.ts'
import { assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

const OWN = { ownTurns: true } as const
const REQUEST = 'codebuddy.ai/requestId'
/** The documentation's own messages, with the request they belong to. */
const begin = (requestId: string) => ({
  update: {
    sessionUpdate: 'session_info_update',
    _meta: { 'codebuddy.ai/unsolicitedTurn': { requestId, reason: 'background_drain' }, [REQUEST]: requestId },
  },
})
const says = (text: string, requestId?: string) => ({
  update: {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    ...(requestId ? { _meta: { [REQUEST]: requestId } } : {}),
  },
})
const end = (requestId?: string) => ({
  update: { sessionUpdate: 'session_end', ...(requestId ? { _meta: { [REQUEST]: requestId } } : {}) },
})
const endInMeta = (requestId: string) => ({
  update: { sessionUpdate: 'session_info_update', _meta: { session_end: { requestId }, [REQUEST]: requestId } },
})
const wait = (ms: number) => ({ wait: ms })
const team = (value: Record<string, unknown>) => ({
  update: { sessionUpdate: 'session_info_update', _meta: { 'codebuddy.ai/teamUpdate': value } },
})
const members = (...list: Array<[name: string, status: string]>) =>
  team({
    type: 'member_status_change',
    teamName: 'my-team',
    isAutoTeam: false,
    members: list.map(([name, status]) => ({
      name,
      color: 'blue',
      description: `${name} at work`,
      status,
      taskId: 'agent-abc123',
      sessionId: 'session-xyz',
      tokenUsage: { inputTokens: 1000, outputTokens: 500, lastContextWindow: 42000 },
      toolCallCount: 5,
    })),
  })
const memberSays = (name: unknown, text: string) => ({
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, _meta: { 'codebuddy.ai/memberEvent': name } },
})
const memberRuns = (name: string, fields: Record<string, unknown>) => ({
  update: { sessionUpdate: 'tool_call', toolCallId: 'm1', ...fields, _meta: { 'codebuddy.ai/memberEvent': name } },
})
const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`
/** A turn that says `ok`; after its answer the agent does `later` by itself. */
const then = (...later: unknown[]) => steps({ say: 'ok' }, { later, after: 30 })

async function open(env: Record<string, string> = {}, options: Parameters<typeof fakeAgent>[1] = {}) {
  const fixture = await fakeAgent({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'resume', ...env }, options, { presetId: 'codebuddy' })
  const bridge = await fixture.open()
  const received = async () =>
    (await fixture.log())
      .filter(entry => entry.event === 'recv' && (entry.method === 'session/cancel' || entry.method === 'session/prompt'))
      .map(entry => entry.method)
  return { ...fixture, bridge, received }
}
const ownTurns = (detail: DriverTaskDetail) => detail.messages.filter(message => message.ownTurn).length
const over = (bridge: Bridge, id: string, turns = 1) =>
  until(bridge, id, detail => !['running', 'waiting-approval'].includes(detail.summary.status) && ownTurns(detail) === turns)
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('a turn CodeBuddy begins by itself', () => {
  it.each([
    ['as an update', end('r1')],
    ['as an update without its request', end()],
    ['in the metadata of one', endInMeta('r1')],
  ])('is shown with what it says, runs and asks, and ends with its session_end %s', async (_name, last) => {
    const { bridge, start, received } = await open()
    const call = { toolCallId: 'c1', title: 'Collect results', kind: 'execute' }
    const ask = {
      request: {
        method: 'session/request_permission',
        params: {
          sessionId: '$SESSION',
          toolCall: { ...call, status: 'pending' },
          options: [
            { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ],
        },
      },
    }
    const id = await start(
      bridge,
      then(
        begin('r1'),
        { update: { sessionUpdate: 'tool_call', ...call, status: 'pending', _meta: { [REQUEST]: 'r1' } } },
        ask,
        { update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', _meta: { [REQUEST]: 'r1' } } },
        says(' all workers are done', 'r1'),
        // The end of another request is not its end.
        end('r0'),
        wait(30),
        says('.', 'r1'),
        last,
      ),
      OWN,
    )
    const waiting = await until(bridge, id, detail => detail.approvals.length > 0)
    expect(waiting.messages.find(message => message.ownTurn)!.ownTurn).toMatchObject({ cause: 'background' })
    await bridge.decide(waiting.approvals[0]!.id, 'allow')
    const detail = await over(bridge, id)
    expect(assistantText(detail)).toContain('all workers are done.')
    expect(detail.messages.find(message => message.tool?.title === 'Collect results')).toMatchObject({ state: 'completed' })
    expect(detail.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
    expect(await received()).toEqual(['session/prompt'])
  })

  it('that follows another at once is a turn of its own, also when the first never said that it ended', async () => {
    const { bridge, start } = await open()
    const id = await start(
      bridge,
      then(begin('r1'), says('one', 'r1'), end('r1'), begin('r2'), says('two', 'r2'), begin('r3'), says('three', 'r3'), end('r3')),
      OWN,
    )
    const detail = await over(bridge, id, 3)
    expect(detail.messages.filter(message => message.role === 'assistant').map(message => message.text)).toEqual([
      'ok',
      'one',
      'two',
      'three',
    ])
  })

  it.each([
    ['says that it ended', [end('r1')], 'cancelled'],
    ['says nothing more', [], 'interrupted'],
  ])('ends with a stop, also one after which CodeBuddy %s', async (_name, last, outcome) => {
    const { bridge, start, prompt, received } = await open({}, { cancelGraceMs: 1_000 })
    const id = await start(bridge, then(begin('r1'), says('begun', 'r1'), { later: last, after: 400 }, wait(5_000)), OWN)
    await until(bridge, id, detail => detail.liveText === 'begun')
    await bridge.cancel(id)
    const detail = await settled(bridge, id)
    expect(detail.summary.runOutcome).toBe(outcome)
    expect(await received()).toEqual(['session/prompt', 'session/cancel'])
    await prompt(bridge, id, 'echo next')
    expect(assistantText(await settled(bridge, id))).toMatch(/^okbegun.*next/su)
  })

  it('is stopped when Latch does not take it, says nothing, and a message waits for its end', async () => {
    const { bridge, start, prompt, received } = await open()
    const id = await start(bridge, then(begin('r1'), says('unseen', 'r1'), wait(5_000)))
    await vi.waitFor(async () => expect(await received()).toEqual(['session/prompt', 'session/cancel']))
    const before = await bridge.detail(id)
    expect(assistantText(before)).toBe('ok')
    expect(ownTurns(before)).toBe(0)
    await prompt(bridge, id, steps(says('unseen too', 'r1'), { say: 'answered' }))
    await pause(100)
    expect(await received()).toEqual(['session/prompt', 'session/cancel'])
    expect((await bridge.detail(id)).summary.status).toBe('running')
    // It never says that it ended: the message goes out all the same, and what is left of that turn is not in its answer.
    const detail = await until(bridge, id, item => item.summary.status !== 'running', 15_000)
    expect(assistantText(detail)).toBe('okanswered')
    expect((await received()).filter(method => method === 'session/prompt')).toHaveLength(2)
  }, 20_000)

  it('belongs to the message that is running, whose answer it neither ends nor doubles', async () => {
    const { bridge, start, received } = await open()
    const id = await start(bridge, steps(begin('r1'), says('drained', 'r1'), end('r1'), { say: ' and answered' }), OWN)
    const detail = await settled(bridge, id)
    expect(assistantText(detail)).toBe('drained and answered')
    expect(ownTurns(detail)).toBe(0)
    expect(await received()).toEqual(['session/prompt'])
  })

  it('what a worker asks once its turn is over is put to the person', async () => {
    const { bridge, start, received, log } = await open()
    const ask = {
      request: {
        method: 'session/request_permission',
        params: {
          sessionId: '$SESSION',
          toolCall: { toolCallId: 'w1', title: 'Run the tests', kind: 'execute', status: 'pending' },
          options: [
            { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ],
        },
      },
    }
    const done = { update: { sessionUpdate: 'tool_call_update', toolCallId: 'w1', status: 'completed' } }
    const id = await start(bridge, then(ask, done, wait(50), begin('r1'), says('all done', 'r1'), end('r1')), OWN)
    const waiting = await until(bridge, id, detail => detail.approvals.length > 0)
    await bridge.decide(waiting.approvals[0]!.id, 'allow')
    const detail = await over(bridge, id, 2)
    expect(detail.messages.filter(message => message.ownTurn).map(message => message.ownTurn!.cause)).toEqual(['other', 'background'])
    expect(detail.messages.find(message => message.tool?.title === 'Run the tests')).toMatchObject({ state: 'completed' })
    expect((await log()).filter(entry => entry.event === 'recv' && entry.result !== undefined).map(entry => entry.result)).toEqual([
      { outcome: { outcome: 'selected', optionId: 'yes' } },
    ])
    expect(await received()).toEqual(['session/prompt'])
  })

  it('that dies with its process is over', async () => {
    const { bridge, start, log } = await open()
    const id = await start(bridge, then(begin('r1'), says('begun', 'r1'), wait(60_000)), OWN)
    await until(bridge, id, detail => detail.liveText === 'begun')
    process.kill((await log())[0]!.pid, 'SIGKILL')
    const detail = await over(bridge, id)
    expect(detail.summary.runOutcome).toBe('interrupted')
  })
})

describe('a team', () => {
  const rows = (detail: DriverTaskDetail) =>
    detail.messages.flatMap(({ subagent }) =>
      subagent ? [{ title: subagent.title, status: subagent.status, says: subagent.steps.map(step => step.text || step.tool?.title) }] : [],
    )

  it('is shown as subagents, and what they say is not the session’s own', async () => {
    const { bridge, start } = await open()
    const id = await start(
      bridge,
      steps(
        team({ type: 'team_created', teamName: 'my-team' }),
        members(['ux-designer', 'running'], ['tech-architect', 'running'], ['idler', 'done']),
        memberSays('tech-architect', 'Analyzing '),
        memberSays('ux-designer', 'Drawing'),
        memberSays('tech-architect', 'the proposal'),
        memberRuns('tech-architect', { title: 'Read the proposal', kind: 'read', status: 'completed' }),
        // Not a name: whoever it is, it is not the session.
        memberSays({ name: 'x' }, 'nobody'),
        { say: 'Working on it' },
        members(['ux-designer', 'done'], ['tech-architect', 'failed'], ['idler', 'done']),
      ),
    )
    const detail = await settled(bridge, id)
    expect(assistantText(detail)).toBe('Working on it')
    expect(rows(detail)).toEqual([
      { title: 'ux-designer', status: 'done', says: ['Drawing'] },
      { title: 'tech-architect', status: 'failed', says: ['Analyzing the proposal', 'Read the proposal'] },
    ])
  })

  it('keeps showing a member at work after the turn, though it says nothing more', async () => {
    const { bridge, start } = await open()
    const id = await start(bridge, steps(members(['ux-designer', 'running']), { say: 'ok' }))
    await settled(bridge, id)
    await pause(50)
    expect(rows(await bridge.detail(id))).toEqual([{ title: 'ux-designer', status: 'running', says: [] }])
  })

  it('goes on after the turn, keeps the process, and lets it go when it is over', async () => {
    const { bridge, start, log } = await open({}, { idleMs: 60 })
    const gone = async () => (await log()).some(entry => entry.event === 'exit' || entry.event === 'signal')
    const id = await start(
      bridge,
      steps(
        members(['ux-designer', 'running']),
        { say: 'ok' },
        { later: [memberSays('ux-designer', 'still here'), wait(600), members(['ux-designer', 'completed'])], after: 60 },
      ),
    )
    await settled(bridge, id)
    await until(bridge, id, detail => rows(detail)[0]?.status === 'running' && rows(detail)[0]!.says.length === 1)
    await pause(300)
    expect(await gone()).toBe(false)
    expect((await bridge.detail(id)).summary.status).toBe('idle')
    await until(bridge, id, detail => rows(detail)[0]?.status === 'done')
    await vi.waitFor(async () => expect(await gone()).toBe(true), { timeout: 5_000 })
    expect(assistantText(await bridge.detail(id))).toBe('ok')
  })

  it('that is deleted works no longer, and one of the same name later has its own row', async () => {
    const { bridge, start } = await open()
    const id = await start(
      bridge,
      steps(
        members(['ux-designer', 'running']),
        memberSays('ux-designer', 'first'),
        team({ type: 'team_deleted', teamName: 'my-team' }),
        memberSays('ux-designer', ' and last'),
        members(['ux-designer', 'running']),
        memberSays('ux-designer', 'second'),
        members(['ux-designer', 'done']),
      ),
    )
    expect(rows(await settled(bridge, id))).toEqual([
      { title: 'ux-designer', status: 'cancelled', says: ['first and last'] },
      { title: 'ux-designer', status: 'done', says: ['second'] },
    ])
  })
})

it('a command that ended with an exit code of its own is one that failed', () => {
  const read = (update: Record<string, unknown>) =>
    codebuddyProfile.normalizeUpdate!({ sessionUpdate: 'tool_call_update', toolCallId: 'c', ...update }).status
  const raw = (value: unknown) => ({ _meta: { 'codebuddy.ai/rawResponse': value } })
  expect(read({ status: 'completed', ...raw({ exitCode: 2 }) })).toBe('failed')
  for (const value of [{ exitCode: 0 }, { exitCode: '2' }, { exitCode: null }, 'x', null, undefined])
    expect(read({ status: 'completed', ...raw(value) })).toBe('completed')
  expect(read({ status: 'in_progress', ...raw({ exitCode: 2 }) })).toBe('in_progress')
  expect(read({ status: 'completed' })).toBe('completed')
})

it('is shown as failed in the conversation', async () => {
  const { bridge, start } = await open()
  const call = { toolCallId: 'c1', title: 'Run the tests', kind: 'execute' }
  const failed = { status: 'completed', _meta: { 'codebuddy.ai/rawResponse': { exitCode: 2 } } }
  const id = await start(
    bridge,
    steps(
      { update: { sessionUpdate: 'tool_call', ...call, status: 'in_progress' } },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', ...failed } },
      { say: 'they fail' },
    ),
  )
  const detail = await settled(bridge, id)
  expect(detail.messages.find(message => message.tool?.title === 'Run the tests')).toMatchObject({ state: 'failed' })
  expect(detail.summary.runOutcome).toBe('completed')
})

it('asks to go on with a plan it shows, in its own words for the answers', async () => {
  const { bridge, start } = await open()
  const ask = (fields: Record<string, unknown>) => ({
    request: {
      method: 'session/request_permission',
      params: {
        sessionId: '$SESSION',
        toolCall: { toolCallId: 'p1', title: 'ExitPlanMode', kind: 'switch_mode', status: 'pending', rawInput: {}, ...fields },
        options: [
          { optionId: 'yes', name: 'Yes, and approve each edit', kind: 'allow_once' },
          { optionId: 'no', name: 'No, keep planning', kind: 'reject_once' },
        ],
      },
    },
  })
  const plan = { 'codebuddy.ai/plan': '# Plan\n1. Read', 'codebuddy.ai/planFilePath': '/w/plan.md' }
  const id = await start(bridge, steps(ask({ _meta: plan }), ask({ rawInput: { a: 1 }, _meta: { 'codebuddy.ai/plan': ' ' } })))
  const [first] = (await until(bridge, id, detail => detail.approvals.length === 1)).approvals
  expect(JSON.parse(first!.tool!.input!)).toEqual({ plan: '# Plan\n1. Read', planFilePath: '/w/plan.md' })
  expect(first).not.toHaveProperty('plan')
  expect(first!.options!.map(option => option.label)).toEqual(['Yes, and approve each edit', 'No, keep planning'])
  await bridge.decide(first!.id, 'allow')
  const [second] = (await until(bridge, id, detail => detail.approvals.some(item => item.id !== first!.id))).approvals
  expect(JSON.parse(second!.tool!.input!)).toEqual({ a: 1 })
  await bridge.decide(second!.id, 'reject')
  await settled(bridge, id)
})

describe('text added to a turn', () => {
  const STEER = 'session/steer'
  const takes = (result: unknown) => ({ FAKE_ACP_ANSWERS: JSON.stringify({ [STEER]: { needs: ['sessionId'], result } }) })
  const sent = async (fixture: Awaited<ReturnType<typeof open>>) =>
    (await fixture.log()).filter(entry => entry.event === 'recv' && entry.method === STEER).map(entry => entry.params)

  it('goes to a CodeBuddy that knows the request, which adds nothing when it is asked whether it does', async () => {
    const fixture = await open(takes({ steered: true }))
    const { bridge, start } = fixture
    const id = await start(bridge, steps({ say: 'one' }, { await: STEER }, { say: ' two' }, wait(50)))
    await until(bridge, id, detail => detail.liveText === 'one')
    expect(await bridge.steer!(id, 'use the other file', 'steer-1')).toBe('injected')
    const detail = await settled(bridge, id)
    expect(detail.messages.filter(item => item.role === 'user').map(item => item.text)).toContain('use the other file')
    expect(await sent(fixture)).toEqual([
      {},
      {
        sessionId: expect.any(String),
        contentBlocks: [{ type: 'text', text: 'use the other file' }],
        clientUserMessageId: expect.any(String),
      },
    ])
  })

  it('waits for the end of the turn where CodeBuddy does not know it, or does not take it', async () => {
    for (const [env, asked] of [
      [{}, 1],
      [takes({ steered: false }), 2],
    ] as const) {
      const fixture = await open(env)
      const { bridge, start } = fixture
      const id = await start(bridge, steps({ say: 'one' }, wait(300)))
      await until(bridge, id, detail => detail.liveText === 'one')
      expect(await bridge.steer!(id, 'more', 'steer-2')).toBe('prompt-required')
      await settled(bridge, id)
      expect(await sent(fixture)).toHaveLength(asked)
    }
  })

  it('is not sent twice when nobody knows whether CodeBuddy has it', async () => {
    const answered = (reply: () => Promise<unknown>) => {
      const made = codebuddyDialect(dialectIo({ request: reply }))
      return { support: () => made.support({}), steer: () => made.steer!({ sessionId: 's', prompt: [], timeoutMs: 40 }) }
    }
    expect(await answered(() => Promise.resolve({})).steer()).toBe('unknown')
    expect(await answered(() => Promise.reject(new RpcError(RPC.internal, 'compacting'))).steer()).toBe('promptRequired')
    await expect(answered(() => Promise.reject(new RequestTimeout(STEER))).steer()).rejects.toBeInstanceOf(RequestTimeout)
    // Neither silence nor an answer to nothing says that it can.
    for (const reply of [() => Promise.reject(new RequestTimeout(STEER)), () => Promise.resolve({ steered: false })])
      expect(await answered(reply).support()).toEqual({})
    expect(await answered(() => Promise.reject(new RpcError(RPC.invalidParams, 'no session'))).support()).toEqual({ steer: true })
  })
})

describe('what never says that it is over', () => {
  afterEach(() => void vi.useRealTimers())

  /** The dialect with a session that had a prompt, and what it asked of the wire. */
  function dialect(taken: boolean) {
    vi.useFakeTimers()
    const calls: unknown[][] = []
    const made = codebuddyDialect(
      dialectIo({
        notify: (method, params) => void calls.push([method, params]),
        report: (_method, params) => void calls.push(['report', (params as { update: { state?: { state: string } } }).update.state?.state]),
        beginTurn: sessionId => {
          calls.push(['begin', sessionId])
          return Promise.resolve(taken)
        },
        endTurn: (sessionId, result) => void calls.push(['end', result instanceof Error ? 'error' : result]),
      }),
    )
    made.prompt!({ sessionId: 's' })
    made.ended!('s')
    const say = (step: { update: Record<string, unknown> }) => made.observe!('session/update', { sessionId: 's', update: step.update })
    return { made, calls, say }
  }
  const MINUTE = 60_000

  it.each(['session/request_permission', 'elicitation/create'])(
    'a turn ends as failed once it is long silent, but waits with %s',
    async asks => {
      const { made, calls, say } = dialect(true)
      say(begin('r1'))
      await vi.advanceTimersByTimeAsync(29 * MINUTE)
      say(says('alive', 'r1'))
      await vi.advanceTimersByTimeAsync(29 * MINUTE)
      made.answer!(asks, { sessionId: 's' })
      made.answer!('session/request_permission', { sessionId: 's' })
      made.answered!('session/request_permission', { sessionId: 's' })
      say(says('of another worker', 'r1'))
      await vi.advanceTimersByTimeAsync(300 * MINUTE)
      expect(calls).toEqual([['begin', 's']])
      // From the answer on it is waited for again, though it says nothing more.
      made.answered!(asks, { sessionId: 's' })
      await vi.advanceTimersByTimeAsync(31 * MINUTE)
      expect(calls).toEqual([
        ['begin', 's'],
        ['session/cancel', { sessionId: 's' }],
        ['end', 'error'],
      ])
      // Whatever it says after that is no part of the session, its late end included.
      expect(say(says('late', 'r1'))).toBe(true)
      say(end('r1'))
      expect(calls).toHaveLength(3)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('a request that Latch answers by itself does not keep a turn', async () => {
    const { made, calls, say } = dialect(true)
    say(begin('r1'))
    made.answer!('fs/read_text_file', { sessionId: 's' })
    await vi.advanceTimersByTimeAsync(31 * MINUTE)
    expect(calls.at(-1)).toEqual(['end', 'error'])
  })

  it('a session that is new is followed however many there were, but not in place of one at work', () => {
    const { made, calls } = dialect(true)
    const at = (sessionId: string, step: { update: Record<string, unknown> }) =>
      made.observe!('session/update', { sessionId, update: step.update })
    made.prompt!({ sessionId: 'working' })
    at('working', members(['a', 'running']))
    made.ended!('working')
    for (let n = 0; n < 100; n++) {
      made.prompt!({ sessionId: `s${n}` })
      made.ended!(`s${n}`)
    }
    calls.length = 0
    at('s99', members(['b', 'running']))
    at('working', members(['a', 'done']))
    expect(calls).toEqual([
      ['report', 'running'],
      ['report', 'idle'],
    ])
  })

  it('a turn that is not taken says nothing, and is over when CodeBuddy says so or begins another', async () => {
    const { calls, say } = dialect(false)
    say(begin('r1'))
    // How long it may go on is the wire's to say.
    for (let minute = 0; minute < 40; minute++) {
      await vi.advanceTimersByTimeAsync(MINUTE)
      expect(say(says('unseen', 'r1'))).toBe(true)
    }
    expect(calls).toEqual([['begin', 's']])
    say(end('r1'))
    say(begin('r2'))
    await vi.advanceTimersByTimeAsync(0)
    say(begin('r3'))
    expect(calls.slice(1)).toEqual([
      ['end', { stopReason: 'end_turn' }],
      ['begin', 's'],
      ['end', { stopReason: 'end_turn' }],
      ['begin', 's'],
    ])
  })

  it('a member is given up after a long silence, and works again when it says so', async () => {
    const { made, calls, say } = dialect(true)
    say(members(['ux-designer', 'running']))
    say(members(['ux-designer', 'running']))
    expect(made.working).toBe(true)
    await vi.advanceTimersByTimeAsync(31 * MINUTE)
    expect(made.working).toBe(false)
    expect(calls).toEqual([
      ['report', 'running'],
      ['report', 'idle'],
    ])
    say(members(['ux-designer', 'running']))
    expect(made.working).toBe(true)
    say(team({ type: 'team_deleted', teamName: 'my-team' }))
    expect(made.working).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a member at work is said to be again after a turn ends, one that is done is not', () => {
    const { made, calls, say } = dialect(true)
    say(members(['a', 'running'], ['b', 'running']))
    say(members(['a', 'running'], ['b', 'done']))
    made.ended!('s')
    calls.length = 0
    say(members(['a', 'running'], ['b', 'done']))
    expect(calls).toEqual([['report', 'running']])
  })

  it('members of a session just opened are its history, and only so many are kept', () => {
    const { made, calls, say } = dialect(true)
    const other = (step: { update: Record<string, unknown> }) =>
      made.observe!('session/update', { sessionId: 'opened', update: step.update })
    expect(other(memberSays('a', 'long ago'))).toBe(true)
    other(members(['a', 'running']))
    expect(calls).toEqual([])
    say(members(...Array.from({ length: 200 }, (_, at) => [`m${at}`, 'running'] as [string, string])))
    expect(calls).toHaveLength(64)
    expect(say(memberSays('one more', 'hello'))).toBe(true)
    expect(calls).toHaveLength(64)
  })
})

it('nothing of it is noted as unknown to Latch', async () => {
  const { bridge, start } = await open()
  const id = await start(bridge, then(begin('r1'), says('one', 'r1'), end('r1')), OWN)
  expect(systemText(await over(bridge, id))).not.toContain('session_end')
})
