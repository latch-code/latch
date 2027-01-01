import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@latch-code/protocol'
import { BACKGROUND_UPDATE, GOAL_UPDATE, RPC, RpcError } from '../src/protocol.ts'
import { HARNESS_PROFILES } from '../src/profiles/index.ts'
import { readDshGoal } from '../src/profiles/dsh-activity.ts'
import { DSH_LINE_BYTES, dshDialect } from '../src/wires/dialects/dsh.ts'
import { dialectIo } from './helpers/dialect-io.ts'
import { assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

const DAY = 24 * 60 * 60_000
const end = { stopReason: 'end_turn' }
const kid = (state: string, more: Record<string, unknown> = {}) => ({
  sessionUpdate: 'subagent_update',
  sessionId: 'kid',
  state: { state, ...more },
})
const says = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const message = (text: string) => [{ type: 'text', text }]

describe('what Latch’s plugin tells of DeepSeek Harness', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  /** The dialect between a DeepSeek Harness that tells this and a Latch that takes its turns or does not. */
  function speaking({ takes = true, close = async () => ({}) as unknown } = {}) {
    const calls: unknown[][] = []
    const work: unknown[] = []
    const dialect = dshDialect(
      dialectIo({
        request: async method => {
          calls.push([method])
          return close()
        },
        notify: (method, params) => void calls.push([method, params]),
        report: (method, params, ofTurn) =>
          void (method === BACKGROUND_UPDATE ? work.push(params) : calls.push(['report', (params as { update: unknown }).update, ofTurn])),
        beginTurn: async (_sessionId, cause) => {
          calls.push(['begin', cause])
          return takes
        },
        endTurn: (_sessionId, result) => void calls.push(['end', result]),
        quit: () => void calls.push(['quit']),
      }),
    )
    const tell = (said: Record<string, unknown>) =>
      dialect.observe!('_latch/activity', { sessionId: 's', running: true, hears: true, ...said })
    const update = (value: Record<string, unknown>, sessionId = 's') => dialect.observe!('session/update', { sessionId, update: value })
    /** What was called since the last look. */
    const seen = async (wait = 0) => {
      await vi.advanceTimersByTimeAsync(wait)
      return calls.splice(0)
    }
    const prompt = () => {
      dialect.prompt!({ sessionId: 's', prompt: [] })
      tell({ cause: 'user' })
    }
    /** What becomes of the prompt once it was answered. */
    const answered = (result: unknown = end) => {
      const became = vi.fn()
      const rest = dialect.goesOn!('s', result)
      if (rest) void rest.then(became, became).finally(() => dialect.ended!('s'))
      else dialect.ended!('s')
      return rest && became
    }
    return { dialect, tell, update, prompt, seen, answered, work }
  }

  it('says that something goes on in the background, each time that begins or ends', () => {
    const { tell, work } = speaking()
    tell({})
    tell({ jobs: true })
    tell({ jobs: true, running: false })
    tell({ jobs: false, running: false })
    expect(work).toEqual([
      { sessionId: 's', work: [{ id: 'jobs', kind: 'task', label: '' }] },
      { sessionId: 's', work: [] },
    ])
  })

  it('ends a turn with its answer, though what was said last of it came later', async () => {
    const { prompt, answered, tell, seen } = speaking()
    prompt()
    expect(answered()).toBeUndefined()
    tell({ running: false, ...end })
    expect(await seen(60_000)).toEqual([])
  })

  it.each([
    ['its goal goes on', { goal: true }],
    ['one of its own commands runs', { command: true }],
  ])('keeps the turn open while %s, and ends it as the last of it ended', async (_why, more) => {
    const { prompt, answered, tell } = speaking()
    prompt()
    tell(more)
    const became = answered()!
    // A round of the goal is part of the same turn.
    tell({ ...more, cause: 'goal' })
    await vi.advanceTimersByTimeAsync(DAY)
    expect(became).not.toHaveBeenCalled()
    tell({ running: false, stopReason: 'max_tokens' })
    await vi.advanceTimersByTimeAsync(0)
    expect(became).toHaveBeenCalledExactlyOnceWith({ stopReason: 'max_tokens' })
  })

  it('fails a turn whose last round failed, in the words of its ACP server', async () => {
    const { prompt, answered, tell } = speaking()
    prompt()
    tell({ goal: true })
    const became = answered()!
    tell({ running: false, error: 'no such model' })
    await vi.advanceTimersByTimeAsync(0)
    expect(became.mock.calls[0]![0]).toBeInstanceOf(RpcError)
    expect(became.mock.calls[0]![0]).toMatchObject({ code: RPC.internal, message: 'turn failed: no such model' })
  })

  it('hands on a subagent and what it says, and stops that one alone', async () => {
    const { prompt, update, seen, dialect } = speaking()
    prompt()
    expect(update(kid('running'))).toBe(true)
    expect(update(says('from the subagent'), 'kid')).toBe(true)
    // The session's own words are the runtime's to read.
    expect(update(says('from the session'))).toBeUndefined()
    expect(update(says('from nobody known'), 'stranger')).toBeUndefined()
    expect(await seen()).toEqual([
      ['report', kid('running'), undefined],
      ['report', says('from the subagent'), undefined],
    ])
    expect(dialect.activeSubagent!('kid')).toBe(true)
    expect(dialect.stopSubagent!('stranger')).toBe(false)
    expect(dialect.stopSubagent!('kid')).toBe(true)
    expect(await seen()).toEqual([['_latch/stop', { sessionId: 'kid' }]])
    update(kid('idle', { stopReason: 'cancelled' }))
    expect(dialect.activeSubagent!('kid')).toBe(false)
  })

  describe('after the person stopped a prompt', () => {
    const stopped = async (options?: Parameters<typeof speaking>[0], hears = true) => {
      const dsh = speaking(options)
      dsh.prompt()
      dsh.tell({ hears })
      dsh.update(kid('running'))
      await dsh.seen()
      const cancel = { sessionId: 's' }
      expect(dsh.dialect.cancel!(cancel)).toBe(cancel)
      dsh.dialect.cancelled!('s')
      expect(await dsh.seen()).toEqual([['_latch/stop', cancel]])
      return { ...dsh, became: dsh.answered({ stopReason: 'cancelled' })! }
    }

    it('is over once all of it rests', async () => {
      const { became, tell, update, seen } = await stopped()
      await vi.advanceTimersByTimeAsync(9_999)
      update(kid('idle', { stopReason: 'cancelled' }))
      expect(became).not.toHaveBeenCalled()
      tell({ running: false, stopReason: 'end_turn' })
      expect((await seen(60_000)).map(([what]) => what)).toEqual(['report'])
      expect(became).toHaveBeenCalledExactlyOnceWith({ stopReason: 'cancelled' })
    })

    it('closes the session, and with it the process, where something goes on', async () => {
      const { became, seen } = await stopped()
      expect(await seen(9_999)).toEqual([])
      expect(await seen(1)).toEqual([['session/close'], ['report', kid('idle', { stopReason: 'cancelled' }), undefined], ['quit']])
      expect(became).toHaveBeenCalledExactlyOnceWith({ stopReason: 'cancelled' })
    })

    it('closes it at once where the plugin does not hear Latch', async () => {
      const { became, seen } = await stopped({}, false)
      expect((await seen(1)).map(([what]) => what)).toEqual(['session/close', 'report', 'quit'])
      expect(became).toHaveBeenCalledOnce()
    })

    it('never calls it stopped where the session cannot be closed', async () => {
      const { became, seen } = await stopped({ close: () => Promise.reject(new Error('no')) })
      expect(await seen(DAY)).toEqual([['session/close']])
      expect(became).not.toHaveBeenCalled()
    })
  })

  it('closes a session whose version says nothing at all of it', async () => {
    const { dialect, answered, seen } = speaking()
    dialect.prompt!({ sessionId: 's', prompt: [] })
    dialect.cancelled!('s')
    const became = answered({ stopReason: 'cancelled' })!
    expect((await seen(1)).map(([what]) => what)).toEqual(['session/close', 'quit'])
    expect(became).toHaveBeenCalledOnce()
  })

  describe('of a turn it began by itself', () => {
    it.each([
      ['background', 'background'],
      ['goal', 'goal'],
      ['user', 'other'],
      ['new in a later version', 'other'],
    ])('begins one of Latch’s for the cause %s, and ends it with the last of it', async (cause, as) => {
      const { prompt, answered, tell, seen } = speaking()
      prompt()
      answered()
      tell({ cause })
      tell({ cause: 'goal' })
      expect(await seen()).toEqual([['begin', as]])
      tell({ running: false, ...end })
      expect(await seen()).toEqual([['end', end]])
    })

    it('begins one that follows the end of a prompt at once', async () => {
      const { prompt, answered, tell, seen } = speaking()
      prompt()
      tell({ goal: true })
      const became = answered()!
      tell({ running: false, ...end })
      tell({ cause: 'background' })
      expect(await seen()).toEqual([['begin', 'background']])
      expect(became).toHaveBeenCalledOnce()
      tell({ running: false, ...end })
      expect(await seen()).toEqual([['end', end]])
    })

    it('shows nothing of one that Latch does not take', async () => {
      const { prompt, answered, tell, update, seen } = speaking({ takes: false })
      prompt()
      answered()
      tell({ cause: 'background' })
      update(kid('running'))
      update({ sessionUpdate: 'compaction_update', compactionId: 'k' })
      // What is said before Latch answers is marked as that turn's, for the runtime to drop.
      expect(await seen()).toEqual([
        ['begin', 'background'],
        ['report', kid('running'), true],
        ['report', { sessionUpdate: 'compaction_update', compactionId: 'k' }, true],
      ])
      update(says('unseen'), 'kid')
      tell({ running: false, stopReason: 'cancelled' })
      expect(await seen()).toEqual([['end', { stopReason: 'cancelled' }]])
    })

    it('ends one the person stopped as stopped', async () => {
      const { prompt, answered, tell, seen, dialect } = speaking()
      prompt()
      answered()
      tell({ cause: 'goal', goal: true })
      await seen()
      dialect.cancelled!('s')
      tell({ running: false, ...end })
      expect(await seen(60_000)).toEqual([['end', { stopReason: 'cancelled' }]])
    })
  })

  it('keeps its process for a command in the background and a goal, for a week after the last message', async () => {
    const { prompt, answered, tell, dialect } = speaking()
    tell({ running: false, jobs: true })
    expect(dialect.working).toBe(false)
    prompt()
    answered()
    tell({ running: false, ...end })
    expect(dialect.working).toBe(false)
    for (const more of [{ jobs: true }, { goal: true }]) {
      tell({ running: false, ...more })
      expect(dialect.working).toBe(true)
    }
    await vi.advanceTimersByTimeAsync(7 * DAY)
    expect(dialect.working).toBe(false)
  })

  describe('adding to a turn', () => {
    const adding = (delivery?: (state: string) => void) => {
      const dsh = speaking()
      dsh.prompt()
      const steer = (prompt: unknown[]) =>
        dsh.dialect.steer!({ sessionId: 's', prompt, timeoutMs: 1_000, ...(delivery ? { delivery } : {}) })
      const answer = (said: Record<string, unknown>) => dsh.dialect.observe!('_latch/answer', { sessionId: 's', requestId: 1, ...said })
      return { ...dsh, steer, answer }
    }

    it.each([
      [{ outcome: 'injected' }, 'injected'],
      [{ outcome: 'promptRequired' }, 'promptRequired'],
      [{ error: 'what is this' }, 'unknown'],
    ])('answers what the plugin answered: %j', async (said, outcome) => {
      const { steer, answer, seen } = adding()
      const became = steer([...message('one'), ...message('two')])
      expect(await seen()).toEqual([['_latch/add', { sessionId: 's', requestId: 1, text: 'one\n\ntwo' }]])
      answer({ requestId: 9, outcome: 'injected' })
      answer(said)
      await expect(became).resolves.toBe(outcome)
    })

    it.each([
      [{ outcome: 'injected' }, 'consumed'],
      [{ outcome: 'promptRequired' }, 'not-delivered'],
    ])('leaves words its model has not read with it, and says later that they were: %j', async (said, state) => {
      const delivery = vi.fn()
      const { steer, answer } = adding(delivery)
      const became = steer(message('more'))
      await vi.advanceTimersByTimeAsync(1_000)
      await expect(became).resolves.toBe('injected')
      expect(delivery.mock.calls).toEqual([['pending']])
      answer(said)
      answer(said)
      expect(delivery.mock.calls).toEqual([['pending'], [state]])
    })

    it('takes them back where nobody can be told later', async () => {
      const { steer, answer, seen } = adding()
      const became = steer(message('more'))
      expect((await seen(1_000)).at(-1)).toEqual(['_latch/withdraw', { sessionId: 's', requestId: 1 }])
      answer({ outcome: 'promptRequired' })
      await expect(became).resolves.toBe('promptRequired')
    })

    it('leaves to a turn of their own what no turn runs for, and what is too long for a line', async () => {
      const { steer, seen, answered, tell } = adding()
      await expect(steer(message('🙂"'.repeat(DSH_LINE_BYTES / 5)))).resolves.toBe('promptRequired')
      await expect(steer([{ type: 'image' }])).rejects.toMatchObject({ code: RPC.invalidParams })
      tell({ hears: false })
      await expect(steer(message('unheard'))).resolves.toBe('promptRequired')
      tell({})
      answered()
      await expect(steer(message('too late'))).resolves.toBe('promptRequired')
      expect(await seen()).toEqual([])
    })
  })

  it('renames the session, and says why where it does not', async () => {
    const { dialect, seen } = speaking()
    const answer = (requestId: number, said: Record<string, unknown>) =>
      dialect.observe!('_latch/answer', { sessionId: 's', requestId, ...said })
    const first = dialect.rename!('s', 'Mine')
    expect(await seen()).toEqual([['_latch/rename', { sessionId: 's', requestId: 1, title: 'Mine' }]])
    answer(1, { outcome: 'renamed' })
    await expect(first).resolves.toEqual({})
    const second = dialect.rename!('s', '')
    answer(2, { error: 'empty' })
    await expect(second).rejects.toMatchObject({ message: 'empty' })
    const third = dialect.rename!('s', 'Unheard', 100)
    const failed = expect(third).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(100)
    await failed
  })
})

it('reads its goal for the session it is of, with the commands that change it', () => {
  const read = (goal: unknown, sessionId = 's') => readDshGoal({ sessionId, goal }, JSON.stringify(['live', 's']))
  const commands = { pause: '/goal pause', resume: '/goal resume', clear: '/goal clear' }
  const goal = { objective: 'Ship it', status: 'blocked' }
  expect(read({ ...goal, reason: 'Goal reached its configured limit of 9 rounds.' })).toEqual({
    sessionUpdate: GOAL_UPDATE,
    goal: { ...goal, reason: '已到 9 轮上限', commands },
  })
  expect(read({ ...goal, reason: 'No access' })).toMatchObject({ goal: { reason: 'No access' } })
  expect(read(null)).toEqual({ sessionUpdate: GOAL_UPDATE, goal: null })
  expect(read(goal, 'another')).toBeUndefined()
  expect(read({ ...goal, status: 'odd' })).toBeUndefined()
})

it('reads its delegation as a subagent in the background, and no other call', () => {
  const { readSubagentCall } = HARNESS_PROFILES.get('dsh')!
  const read = (title: string, rawInput: unknown) =>
    readSubagentCall!({ toolCallId: 'c', title, rawInput, status: 'in_progress' }, { sessionUpdate: 'tool_call' })
  const input = { description: 'Look', prompt: 'Look around', agent_preset: 'reviewer', model: 'fast' }
  for (const tool of ['subagent', 'subagent_fork'])
    expect(read(tool, input)).toMatchObject({
      kind: 'spawn',
      title: 'Look',
      prompt: 'Look around',
      role: 'reviewer',
      model: 'fast',
      async: true,
    })
  expect(read('subagent', {})).toBeUndefined()
  expect(read('send_message', { agent: 'looker', message: 'more', prompt: 'x' })).toBeUndefined()
})

describe('a session of DeepSeek Harness', () => {
  const activity = (said: Record<string, unknown>) => ({
    notify: { method: '_latch/activity', params: { sessionId: '$SESSION', running: true, hears: true, ...said } },
  })
  const goal = (status: string | null) => ({
    notify: { method: '_latch/goal', params: { sessionId: '$SESSION', goal: status && { objective: 'Ship it', status } } },
  })
  const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`
  const dsh = () => fakeAgent({ FAKE_ACP_PROCESS_MODE: '1' }, { cancelGraceMs: 5_000 }, { presetId: 'dsh' })

  it('is stopped once its subagent is too, whose words are its own', async () => {
    const fixture = await dsh()
    const bridge = await fixture.open()
    const later = [
      { notify: { method: 'session/update', params: { sessionId: 'kid', update: says('last words') } } },
      { update: kid('idle', { stopReason: 'cancelled' }) },
      activity({ running: false, stopReason: 'cancelled' }),
    ]
    const id = await fixture.start(
      bridge,
      steps(activity({ cause: 'user' }), { update: kid('running', {}) }, { say: 'working' }, { later, after: 700 }, { wait: 5_000 }),
    )
    await until(bridge, id, detail => detail.liveText === 'working')
    const stopping = bridge.cancel(id)
    // Its ACP server has answered the prompt by then.
    await new Promise(resolve => setTimeout(resolve, 200))
    expect((await bridge.detail(id)).summary.status).toBe('running')
    await stopping
    const detail = await settled(bridge, id)
    expect(detail.summary.runOutcome).toBe('cancelled')
    expect(detail.messages.find(({ subagent }) => subagent)?.subagent).toMatchObject({ status: 'cancelled' })
    const sent = (await fixture.log()).filter(({ event }) => event === 'recv').map(({ method }) => method)
    expect(sent.slice(-2)).toEqual(['_latch/stop', 'session/cancel'])
  })

  it('goes on with its goal in one turn of its own, however many rounds it takes', async () => {
    const fixture = await dsh()
    const bridge = await fixture.open()
    const round = (text: string) => [activity({ cause: 'goal', goal: true }), { say: text }]
    const later = [
      goal('active'),
      ...round('one'),
      ...round('two'),
      { wait: 1_500 },
      goal('complete'),
      activity({ running: false, ...end }),
    ]
    const sessionId = await fixture.start(
      bridge,
      steps(activity({ cause: 'user' }), { say: 'begun' }, activity({ running: false, ...end }), { later, after: 300 }),
      { ownTurns: true },
    )
    const running = await until(bridge, sessionId, detail => detail.liveText === 'onetwo' || detail.liveText === 'two')
    expect(running.summary.status).toBe('running')
    expect(running.goal).toMatchObject({ objective: 'Ship it', status: 'active', commands: { pause: '/goal pause' } })
    expect(systemText(running)).toContain('目标')
    const detail = await settled(bridge, sessionId)
    expect(detail.goal?.status).toBe('complete')
    expect(detail.messages.filter((row: Message) => row.ownTurn)).toHaveLength(1)
  })
})
