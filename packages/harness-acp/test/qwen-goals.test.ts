import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bridge } from '@latch-code/sdk'
import { HARNESS_PROFILES } from '../src/profiles/index.ts'
import { GOAL_UPDATE, RpcError } from '../src/protocol.ts'
import type { AcpDialect } from '../src/wires/dialect.ts'
import { QWEN_GOAL_METHOD } from '../src/wires/dialects/qwen-work.ts'
import { qwenDialect } from '../src/wires/dialects/qwen.ts'
import { dialectIo } from './helpers/dialect-io.ts'
import { fakeAgent, passesFor, settled, until } from './helpers/fake-bridge.ts'

const SESSION = '$SESSION'
const CONTROL = 'qwen/control/session/goal/control'
const PULL_NOW = 'craft/midTurnSendNow'
const HEARTBEAT = { 'qwen.daemon.activeWorkHeartbeat': { v: 1, intervalMs: 10_000 } }
const OWN = { ownTurns: true } as const

// What Qwen Code sends, as the fake agent's steps, in the order the program sends it.
const chunk = (text: string, meta?: Record<string, unknown>) => ({
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, ...(meta ? { _meta: meta } : {}) },
})
const goalOf = (status: string, revision = 1, lastReason?: string) => ({
  v: 2,
  goal: { goalId: 'goal-1', revision, objective: 'ship it', status, ...(lastReason ? { lastReason } : {}) },
})
const goal = (status: string, revision?: number, lastReason?: string) => chunk('', { goalState: goalOf(status, revision, lastReason) })
const starts = { notify: { method: '_qwencode/start_turn', params: { sessionId: SESSION, source: 'goal' } } }
const ends = (reason = 'end_turn') => ({
  notify: { method: '_qwencode/end_turn', params: { sessionId: SESSION, source: 'goal', reason, promptId: 'p' } },
})
/** Its report of what goes on; `turn`: one that is no prompt's. */
const report = (turn: boolean, more: Record<string, unknown> = {}) => ({
  notify: {
    method: 'qwen/notify/channel/active-work',
    params: { v: 1, sessions: [{ sessionId: SESSION, holds: turn ? [{ category: 'session', id: 'session:active-turn' }] : [], ...more }] },
  },
})
const INTERRUPTED = 'Interrupted by the user. Run /goal resume to continue.'
/** What a stop does to a turn whose model is running. */
const stopped = { await: 'session/cancel', later: [goal('paused', 2, INTERRUPTED), ends('cancelled'), report(false)] }
const timer = (text: string) => ({
  update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text }, _meta: { source: 'cron' } },
})
const then = (later: unknown[], after = 20) => `steps ${JSON.stringify([{ say: 'ok' }, { later, after }])}`

async function open(steps: { goal?: unknown[]; answers?: Record<string, unknown> } = {}, options: Parameters<typeof fakeAgent>[1] = {}) {
  passesFor('qwen', { name: 'qwen-code', version: '0.27.4' })
  const fixture = await fakeAgent(
    {
      FAKE_ACP_CONFIG: 'options',
      FAKE_ACP_MODES: 'default,plan',
      FAKE_ACP_CAPS: 'resume',
      FAKE_ACP_INIT_META: JSON.stringify(HEARTBEAT),
      FAKE_ACP_COMMANDS: JSON.stringify([{ name: 'goal', description: 'goal', _meta: { source: 'builtin-command' } }]),
      FAKE_ACP_SETUP_COMMANDS: '1',
      FAKE_ACP_COMMAND_STEPS: JSON.stringify({ goal: steps.goal ?? [] }),
      FAKE_ACP_ANSWERS: JSON.stringify({ [PULL_NOW]: {}, [CONTROL]: {}, ...steps.answers }),
    },
    options,
    { presetId: 'qwen' },
  )
  const bridge = await fixture.open()
  const received = async (...methods: string[]) =>
    (await fixture.log()).filter(entry => entry.event === 'recv' && methods.includes(entry.method ?? ''))
  /** A session after its first turn, which may begin turns of its own. */
  const session = async (first = 'echo hello', own: { ownTurns?: true } = OWN) => {
    const id = await fixture.start(bridge, first, own)
    await settled(bridge, id)
    return id
  }
  return { ...fixture, bridge, received, session }
}
const said = async (bridge: Bridge, id: string) =>
  (await bridge.detail(id)).messages.filter(message => message.role === 'assistant').map(message => message.text)
const runs = async (bridge: Bridge, id: string) => (await bridge.detail(id)).messages.flatMap(message => message.ownTurn?.cause ?? [])
const quiet = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms))

describe('a goal of Qwen Code', () => {
  it('is one run of its turns, with their words, tools and approvals, and ends as the goal does', async () => {
    const asked = {
      request: {
        method: 'session/request_permission',
        params: {
          sessionId: SESSION,
          toolCall: { toolCallId: 'call', title: 'touch made', kind: 'execute' },
          options: [
            { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ],
        },
      },
    }
    const later = [
      ...[chunk('one'), asked, goal('active'), ends(), goal('active'), report(false), starts, report(true)],
      ...[chunk('two'), { wait: 60 }, goal('complete', 2, 'all is there'), ends(), report(false)],
    ]
    const { bridge, prompt, session } = await open({ goal: [goal('active'), starts, report(true), { later, after: 20 }] })
    const id = await session()
    await prompt(bridge, id, '/goal ship it', OWN)
    const waiting = await until(bridge, id, detail => detail.summary.status === 'waiting-approval')
    expect(waiting.goal).toMatchObject({ objective: 'ship it', status: 'active', commands: { pause: '/goal pause' } })
    await bridge.decide(bridge.approvals()[0]!.id, 'allow')
    const detail = await settled(bridge, id)
    expect(detail.summary.runOutcome).toBe('completed')
    expect(detail.goal).toMatchObject({ status: 'complete', reason: 'all is there' })
    expect(detail.summary.runId).toBe(waiting.summary.runId)
    expect(await runs(bridge, id)).toEqual([])
    // The empty chunk with its state leaves no row, and the words of two turns do not run together.
    const words = await said(bridge, id)
    expect(words).not.toContain('')
    expect(words.at(-1)).toBe('two')
    expect(words.at(-2)).toContain('yes')
  })

  it('is stopped with its turn, and paused', async () => {
    const { bridge, prompt, received, session } = await open({ goal: [goal('active'), starts, { later: [chunk('one'), stopped] }] })
    const id = await session()
    await prompt(bridge, id, '/goal ship it', OWN)
    // Its own turn runs by then: a stop just before that one began has to be sent again.
    await until(bridge, id, detail => detail.goal?.status === 'active' && detail.liveText === 'one')
    await bridge.cancel(id)
    const detail = await settled(bridge, id)
    expect(detail.summary.runOutcome).toBe('cancelled')
    await vi.waitFor(async () => expect((await bridge.detail(id)).goal).toMatchObject({ status: 'paused' }))
    expect((await bridge.detail(id)).goal).not.toHaveProperty('reason')
    expect(await received('session/cancel')).toHaveLength(1)
    await prompt(bridge, id, 'echo after', OWN)
    await settled(bridge, id)
    expect(await runs(bridge, id)).toEqual([])
  })

  it('is paused by its own request where a stop does nothing: while it checks whether the goal is reached', async () => {
    const paused = { updates: [goal('paused', 5).update] }
    const { bridge, prompt, received, session } = await open({
      goal: [goal('active', 4), starts, { later: [{ await: CONTROL, later: [ends()] }] }],
      answers: { [CONTROL]: paused },
    })
    const id = await session()
    await prompt(bridge, id, '/goal ship it', OWN)
    await until(bridge, id, detail => detail.goal?.status === 'active')
    await bridge.cancel(id)
    const detail = await settled(bridge, id)
    expect(detail.summary.runOutcome).toBe('cancelled')
    expect((await received(CONTROL)).map(entry => entry.params)).toEqual([
      expect.objectContaining({ request: { action: 'pause', expectedGoalId: 'goal-1', expectedRevision: 4 } }),
    ])
    expect((await bridge.detail(id)).goal).toMatchObject({ status: 'paused' })
  })

  it('ends when no turn follows, or when the word that one ended never came', async () => {
    const quietly = await open({ goal: [goal('active'), starts, { later: [chunk('one'), ends()] }] })
    const id = await quietly.session()
    await quietly.prompt(quietly.bridge, id, '/goal ship it', OWN)
    expect((await settled(quietly.bridge, id)).summary.runOutcome).toBe('completed')
    const lost = await open({
      goal: [goal('active'), starts, report(true), { later: [chunk('one'), goal('paused'), report(false), report(false)] }],
    })
    const other = await lost.session()
    await lost.prompt(lost.bridge, other, '/goal ship it', OWN)
    expect((await settled(lost.bridge, other)).summary.runOutcome).toBe('completed')
  })

  it('fails with its process, and is shown as paused', async () => {
    const { bridge, prompt, session, log } = await open({ goal: [goal('active'), starts, { later: [chunk('one'), { wait: 5_000 }] }] })
    const id = await session()
    await prompt(bridge, id, '/goal ship it', OWN)
    await until(bridge, id, detail => detail.goal?.status === 'active')
    process.kill((await log()).at(-1)!.pid, 'SIGKILL')
    const detail = await settled(bridge, id)
    expect(detail.summary.runOutcome).toBe('interrupted')
    // Its buttons are still there: the next message starts the program again.
    expect(detail.goal).toMatchObject({ status: 'paused', commands: { resume: '/goal resume' } })
  })

  it('takes in what a person adds, and answers it once', async () => {
    const pull = { request: { method: 'craft/drainMidTurnQueue', params: { sessionId: SESSION, userInputOnly: true } } }
    const { bridge, prompt, session } = await open({
      goal: [goal('active'), starts, { later: [chunk('cut sho'), { await: PULL_NOW }, pull, pull, goal('complete', 2), ends()] }],
    })
    const id = await session()
    await prompt(bridge, id, '/goal ship it', OWN)
    await until(bridge, id, detail => detail.goal?.status === 'active')
    expect(await bridge.steer!(id, 'and this', 'qwen-goal-steer')).toBe('injected')
    const { messages } = await settled(bridge, id)
    expect(messages.filter(message => message.steered).map(message => message.text)).toEqual(['and this'])
    const text = messages.map(message => message.text).join('\n')
    expect(text).toContain('cut sho')
    expect(text.split('"and this"')).toHaveLength(2)
  })

  it('is paused and cleared at once while it runs, and goes on only with a turn of its own', async () => {
    const { bridge, prompt, received, session } = await open({
      goal: [
        goal('active'),
        starts,
        { later: [{ await: CONTROL, later: [chunk('', { goalState: { v: 2, goal: null } }), ends('cancelled')] }] },
      ],
    })
    const id = await session()
    await prompt(bridge, id, '/goal ship it', OWN)
    await until(bridge, id, detail => detail.goal?.status === 'active')
    expect(await bridge.steer!(id, '/goal resume', 'qwen-goal-resume')).toBe('prompt-required')
    expect(await bridge.steer!(id, '/goal clear', 'qwen-goal-clear')).toBe('injected')
    const detail = await settled(bridge, id)
    expect(detail.goal).toBeUndefined()
    // It was carried out, so nobody is told to send it again.
    expect(detail.messages.at(-1)).toMatchObject({ text: '/goal clear', steered: true, steerDelivery: 'consumed' })
    expect(await received(CONTROL)).toHaveLength(1)
    expect(await received('session/prompt')).toHaveLength(2)
  })

  it('that goes on where nobody asked for it is stopped unseen, and a message waits for that', async () => {
    const later = [goal('active'), starts, report(true), chunk('unseen'), { ...stopped, after: 100 }]
    const { bridge, prompt, received, session } = await open()
    const id = await session(then(later), {})
    await vi.waitFor(async () => expect(await received('session/cancel')).toHaveLength(1))
    await prompt(bridge, id, 'echo after')
    const detail = await settled(bridge, id)
    expect(await runs(bridge, id)).toEqual([])
    expect(await said(bridge, id)).not.toContain('unseen')
    expect(detail.goal).toMatchObject({ status: 'paused' })
    expect(detail.messages.at(-1)!.text).toContain('after')
    expect((await received('session/cancel', 'session/prompt')).map(entry => entry.method)).toEqual([
      'session/prompt',
      'session/cancel',
      'session/prompt',
    ])
  })
})

describe('what Qwen Code set a time for', () => {
  it('is a turn of its own for each, also when several are due at once', async () => {
    const later = [
      ...[report(true), timer('first'), chunk('one'), timer('second'), chunk('two'), report(true), report(false)],
      ...[{ wait: 60 }, report(true), timer('third'), chunk('three'), report(false)],
    ]
    const { bridge, session } = await open()
    const id = await session(then(later))
    await vi.waitFor(async () => expect(await runs(bridge, id)).toEqual(['timer', 'timer', 'timer']))
    expect((await settled(bridge, id)).summary.runOutcome).toBe('completed')
    expect((await said(bridge, id)).slice(-3)).toEqual(['one', 'two', 'three'])
  })

  it('keeps its process, until it was cancelled', async () => {
    const call = (toolName: string, status: string, rawInput: unknown, text = '') => ({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolName,
        status,
        rawInput,
        content: text ? [{ type: 'content', content: { type: 'text', text } }] : [],
        _meta: { toolName },
      },
    })
    const set = [
      { update: { sessionUpdate: 'tool_call', toolCallId: 'cron_create', title: 'CronCreate', status: 'pending' } },
      call('cron_create', 'in_progress', { cron: '0 9 * * *', prompt: 'look', recurring: true }),
      call('cron_create', 'completed', undefined, 'Scheduled recurring job ab12cd34 (0 9 * * *). Session-only.'),
    ]
    const cancel = [
      { update: { sessionUpdate: 'tool_call', toolCallId: 'cron_delete', title: 'CronDelete', status: 'pending' } },
      call('cron_delete', 'in_progress', { id: 'ab12cd34' }),
      call('cron_delete', 'completed', undefined, 'Cancelled ab12cd34'),
    ]
    const { bridge, prompt, session, log } = await open({}, { idleMs: 40 })
    const id = await session(`steps ${JSON.stringify(set)}`)
    const over = async () => (await log()).some(entry => entry.event === 'exit' || entry.event === 'signal')
    await quiet(250)
    expect(await over()).toBe(false)
    await prompt(bridge, id, `steps ${JSON.stringify(cancel)}`, OWN)
    await settled(bridge, id)
    await vi.waitFor(async () => expect(await over()).toBe(true), { timeout: 5_000 })
  })
})

describe('a result of work Qwen Code left in the background', () => {
  const asks = (turnId: string) => ({
    request: {
      method: '_qwencode/start_turn',
      params: { sessionId: SESSION, source: 'background_notification', turnId, taskId: 'task', kind: 'shell' },
    },
  })
  const over = (turnId: string) => ({
    notify: { method: '_qwencode/end_turn', params: { sessionId: SESSION, source: 'background_notification', reason: 'end_turn', turnId } },
  })
  const line = (source: string, text: string) => chunk(text, { source, qwenDiscreteMessage: true })
  const turn = (turnId: string) => [
    ...[line('background_task_completed', `${turnId} is done.`), asks(turnId), report(true)],
    ...[line('background_notification', `${turnId} is done.`), line('background_notification_response', `read ${turnId}`)],
    ...[over(turnId), report(false, { finishedBackgroundTurnId: turnId })],
  ]

  it('is a turn of its own for each, which says once that the work is done', async () => {
    const { bridge, session, log } = await open()
    const id = await session(then([...turn('a'), ...turn('b')]))
    await vi.waitFor(async () => expect(await runs(bridge, id)).toEqual(['background', 'background']))
    await settled(bridge, id)
    const words = (await said(bridge, id)).filter(text => /done|read/u.test(text))
    expect(words).toEqual(['a is done.', 'read a', 'b is done.', 'read b'])
    const answers = (await log()).filter(entry => entry.event === 'recv' && entry.result !== undefined).map(entry => entry.result)
    expect(answers).toEqual([{ accepted: true }, { accepted: true }])
  })

  it('waits with it where nobody asked for such turns', async () => {
    const { bridge, prompt, session, received, log } = await open()
    const id = await session(then([line('background_task_completed', 'a is done.'), asks('a')]), {})
    await vi.waitFor(async () => expect((await log()).at(-1)!.result).toEqual({ accepted: false }))
    await prompt(bridge, id, 'echo after')
    await settled(bridge, id)
    expect(await said(bridge, id)).not.toContain('a is done.')
    expect(await runs(bridge, id)).toEqual([])
    expect(await received('session/cancel')).toEqual([])
  })
})

describe('the turns Qwen Code begins, as its dialect follows them', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  /** `take`: what Latch answers when it is offered a turn. */
  function speaking(answers: Record<string, unknown> = {}, take: () => Promise<boolean> = async () => true) {
    const seen: unknown[][] = []
    const reports: unknown[] = []
    const dialect = qwenDialect(
      dialectIo({
        async request(method, params) {
          seen.push([method, params])
          const answer = answers[method]
          const result: unknown = typeof answer === 'function' ? (answer as (params: unknown) => unknown)(params) : answer
          if (result instanceof Error) throw result
          return result ?? {}
        },
        notify: (method, params) => void seen.push([method, params]),
        report: (method, params) => void reports.push([method, params]),
        beginTurn(sessionId, cause) {
          seen.push(['begin', sessionId, cause])
          return take()
        },
        endTurn: (sessionId, result) => void seen.push(['end', sessionId, result]),
      }),
    )
    const initialize = (meta: unknown = HEARTBEAT, version = '0.27.4') =>
      dialect.support({ agentInfo: { name: 'qwen-code', version }, _meta: meta })
    initialize()
    const says = (sessionId: string, ...steps: Array<Record<string, unknown>>) => {
      for (const step of steps) {
        const { update, notify } = JSON.parse(JSON.stringify(step).replaceAll(SESSION, sessionId)) as {
          update?: unknown
          notify?: { method: string; params: unknown }
        }
        if (update) dialect.observe!('session/update', { sessionId, update })
        if (notify) dialect.observe!(notify.method, notify.params)
      }
    }
    const turns = () => seen.filter(([what]) => what === 'begin' || what === 'end').map(entry => entry.slice(0, 2))
    const count = (method: string) => seen.filter(([what]) => what === method).length
    return { dialect, seen, reports, says, turns, count, initialize }
  }
  const text = (value: string) => [{ type: 'text', text: value }]
  const asks = (dialect: AcpDialect, turnId = 't', sessionId = 's') =>
    dialect.answer!('_qwencode/start_turn', { sessionId, source: 'background_notification', turnId, taskId: 'x', kind: 'shell' })

  it('keeps sessions apart', async () => {
    const { dialect, says, turns } = speaking()
    says('a', goal('active'), starts)
    says('b', goal('active'), starts)
    dialect.cancelled!('a')
    says('a', goal('paused', 2), ends('cancelled'))
    expect(turns()).toEqual([
      ['begin', 'a'],
      ['begin', 'b'],
      ['end', 'a'],
    ])
    says('b', ends(), starts, ends())
    await vi.advanceTimersByTimeAsync(1_900)
    expect(turns()).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(200)
    expect(turns().at(-1)).toEqual(['end', 'b'])
  })

  it('pauses a stopped goal at the state it is in by then', async () => {
    let asked = 0
    const { dialect, says, seen } = speaking({
      [CONTROL]: () => (asked++ ? {} : new RpcError(-32009, 'conflict', { errorKind: 'goal_conflict', current: goalOf('active', 7) })),
    })
    says('s', goal('active'), starts)
    dialect.cancelled!('s')
    await vi.advanceTimersByTimeAsync(0)
    expect(seen.filter(([method]) => method === CONTROL).map(([, params]) => (params as { request: object }).request)).toEqual([
      { action: 'pause', expectedGoalId: 'goal-1', expectedRevision: 1 },
      { action: 'pause', expectedGoalId: 'goal-1', expectedRevision: 7 },
    ])
  })

  it('stops a turn that begins after the stop, until the next message', () => {
    const { dialect, says, count } = speaking()
    const send = () => dialect.prompt!({ sessionId: 's', prompt: text('/goal x') })
    send()
    says('s', goal('active'))
    dialect.cancelled!('s')
    says('s', starts)
    expect(count('session/cancel')).toBe(1)
    says('s', goal('paused', 2), ends('cancelled'))
    expect(dialect.goesOn!('s', { stopReason: 'cancelled' })).toBeUndefined()
    dialect.ended!('s')
    send()
    says('s', goal('active', 3), starts)
    expect(count('session/cancel')).toBe(1)
  })

  it('keeps the process for background work after a stop, and not for a session it closed', () => {
    const { dialect, says } = speaking()
    says('s', report(false, { hasRunningBackgroundTasks: true }), chunk('x'), report(false, { hasRunningBackgroundTasks: true }))
    expect(dialect.working).toBe(true)
    dialect.cancelled!('s')
    expect(dialect.working).toBe(true)
    says('other', report(false))
    expect(dialect.working).toBe(false)
  })

  it('leaves `/goal` with anything beside it to a turn of its own, and does not take another word for it', async () => {
    const { dialect, says, count } = speaking()
    says('s', goal('active'), starts)
    const add = (prompt: unknown[]) => dialect.steer!({ sessionId: 's', prompt, timeoutMs: 100 })
    for (const prompt of [[...text('/goal pause'), { type: 'image' }], text('/goal'), text('/goal pause the build')])
      expect(await add(prompt)).toBe('promptRequired')
    expect(count(CONTROL) + count(PULL_NOW)).toBe(0)
    void add(text('/goals'))
    expect(count(PULL_NOW)).toBe(1)
    expect(await add(text('/goal stop'))).toBe('injected')
    expect(count(CONTROL)).toBe(1)
  })

  it('pauses the goal of a turn that Latch does not take', async () => {
    const { says, count } = speaking({}, async () => false)
    says('s', goal('active'), starts)
    await vi.advanceTimersByTimeAsync(0)
    expect(count(CONTROL)).toBe(1)
  })

  it('goes on with a goal whose prompt failed', () => {
    const { dialect, says, turns } = speaking()
    dialect.prompt!({ sessionId: 's', prompt: text('/goal x') })
    says('s', goal('active'), starts)
    expect(turns()).toEqual([])
    dialect.ended!('s')
    says('s', chunk('still here'))
    expect(turns()).toEqual([['begin', 's']])
  })

  it('answers a request for a background turn in time, and gives up one that is taken too late', async () => {
    let take!: (taken: boolean) => void
    const { dialect, turns } = speaking({}, () => new Promise(resolve => (take = resolve)))
    const answer = asks(dialect)
    await vi.advanceTimersByTimeAsync(1_600)
    expect(await answer).toEqual({ accepted: false })
    take(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(turns()).toEqual([
      ['begin', 's'],
      ['end', 's'],
    ])
    dialect.prompt!({ sessionId: 's', prompt: text('x') })
    expect(await asks(dialect)).toEqual({ accepted: false })
  })

  it('stops what comes at a set time when it could not tell its end, and follows no version it was not run on', () => {
    const { dialect, says, seen, turns, initialize } = speaking()
    initialize({})
    says('s', timer('now'))
    expect(turns()).toEqual([])
    expect(seen).toEqual([['session/cancel', { sessionId: 's' }]])
    initialize(HEARTBEAT, '0.26.7')
    says('s', goal('active'), starts)
    expect(seen).toHaveLength(1)
    const send = (value: string) => dialect.prompt!({ sessionId: 's', prompt: text(value) })
    for (const value of ['/goal ship it', '/goal resume']) expect(() => send(value)).toThrow('0.26.8')
    for (const value of ['/goal', '/goal clear', 'a goal', '/goals x']) expect(() => send(value)).not.toThrow()
  })

  it('says nothing of a result nobody takes', () => {
    const { dialect, says, reports } = speaking()
    const retained = chunk('Background result retained after repeated start failures. Send a message to retry.')
    expect(dialect.observe!('session/update', { sessionId: 's', update: retained.update })).toBe(true)
    expect(reports).toEqual([])
    dialect.prompt!({ sessionId: 's', prompt: text('x') })
    says('s', retained)
    expect(reports).toHaveLength(1)
  })

  it('asks again for added text with the next turn, and says what became of it', async () => {
    const { dialect, says, count } = speaking()
    const delivery = vi.fn()
    const add = (value: string) => dialect.steer!({ sessionId: 's', prompt: text(value), timeoutMs: 100, delivery })
    says('s', goal('active'), starts)
    const outcome = add('one')
    await vi.advanceTimersByTimeAsync(150)
    expect(await outcome).toBe('injected')
    expect(delivery.mock.calls).toEqual([['pending']])
    says('s', ends(), starts)
    expect(count(PULL_NOW)).toBe(2)
    expect(await dialect.answer!('craft/drainMidTurnQueue', { sessionId: 's' })).toMatchObject({ items: [{ content: text('one') }] })
    expect(delivery).toHaveBeenLastCalledWith('consumed')
    void add('two')
    await vi.advanceTimersByTimeAsync(150)
    says('s', goal('complete', 2), ends())
    expect(delivery).toHaveBeenLastCalledWith('not-delivered')
  })

  it('names each message, keeps the ones a session is opened with as they are, and tells its goal once a prompt is sent', () => {
    const { dialect, says, reports } = speaking()
    says('s', chunk('old', { timestamp: 1 }), chunk('', { timestamp: 1, goalState: goalOf('paused') }))
    expect(reports).toEqual([[QWEN_GOAL_METHOD, { sessionId: 's', goal: goalOf('paused').goal }]])
    reports.length = 0
    dialect.prompt!({ sessionId: 's', prompt: text('x') })
    expect(reports.splice(0)).toHaveLength(1)
    says('s', chunk('a'), chunk('b'), chunk('', { usage: { inputTokens: 1, outputTokens: 1 } }), chunk('c'))
    const ids = reports.map(entry => ((entry as unknown[])[1] as { update: { messageId: string } }).update.messageId)
    expect(ids[0]).toBe(ids[1])
    expect(ids[2]).not.toBe(ids[0])
  })
})

describe('the state of a goal as Latch shows it', () => {
  const read = HARNESS_PROFILES.get('qwen')!.extensions!.notifications![QWEN_GOAL_METHOD]!
  const key = JSON.stringify(['live', 's'])
  const shown = (status: string, lastReason?: string) =>
    (read({ sessionId: 's', goal: goalOf(status, 1, lastReason).goal }, key) as unknown as { goal: { status: string; reason?: string } })
      .goal

  it('is Qwen Code’s own, with what it writes as a reason in the words of Latch', () => {
    expect(['active', 'paused', 'blocked', 'usage_limited', 'complete'].map(status => shown(status).status)).toEqual([
      ...['active', 'paused', 'blocked', 'limited', 'complete'],
    ])
    const reasons = {
      [INTERRUPTED]: undefined,
      'Paused with /goal pause.': undefined,
      'needs a key from you': 'needs a key from you',
      'Three Goal turns in a row recorded nothing to judge and no proposal. Resume the Goal to try again, or edit it.': '连续 3 轮没有进展',
      'The Goal turn could not finish: 500 from the service. Run /goal resume to continue.': '运行失败：500 from the service',
      'The Goal ran its Goal-turn budget (1,000 turns). Resume the Goal to authorize another window of turns, or clear it.':
        '已到 1,000 轮上限',
      'The Goal ran its active-time budget (1 minute). Resume the Goal to authorize another window of time, or clear it.':
        '已到 1 分钟上限',
    }
    for (const [reason, text] of Object.entries(reasons)) expect(shown('paused', reason).reason, reason).toBe(text)
  })

  it('is that of its own session, and gone once cleared', () => {
    expect(read({ sessionId: 's', goal: null }, key)).toEqual({ sessionUpdate: GOAL_UPDATE, goal: null })
    for (const params of [{ sessionId: 'other', goal: null }, { sessionId: 's' }, { sessionId: 's', goal: { status: 'new' } }, undefined])
      expect(read(params, key)).toBeUndefined()
  })
})
