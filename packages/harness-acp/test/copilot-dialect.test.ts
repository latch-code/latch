import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@latch-code/protocol'
import { RPC, RpcError } from '../src/protocol.ts'
import { copilotDialect } from '../src/wires/dialects/copilot.ts'
import { dialectIo } from './helpers/dialect-io.ts'
import { alive, assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

const EVENT = 'github.com/copilot/sessionEvent'
const mark = (agentId: string) => ({ _meta: { 'github.com/copilot': { agentId } } })
const text = (value: string, messageId?: string) => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text: value },
  ...(messageId ? { messageId } : {}),
})
const started = (toolCallId: string, name: string, more: Record<string, unknown> = {}) => ({
  toolCallId,
  agentName: 'general-purpose',
  agentDisplayName: name,
  agentDescription: `Do ${name}`,
  model: 'gpt-x',
  executionMode: 'sync',
  ...more,
})
const used = { inputTokens: 100, outputTokens: 5, cacheReadTokens: 40, cacheWriteTokens: 0 }
const usage = { inputTokens: 100, outputTokens: 5, cachedReadTokens: 40, cachedWriteTokens: 0, thoughtTokens: 0 }

describe('Copilot’s events', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  /** The dialect between a Copilot that tells this and a Latch that takes its turns or does not. */
  function speaking({ takes = true, close = async () => ({}) as unknown } = {}) {
    const calls: unknown[][] = []
    const dialect = copilotDialect(
      dialectIo({
        request: async (method, params) => {
          calls.push([method, (params as { prompt?: Array<{ text: string }> }).prompt?.[0]?.text])
          return method === 'session/close' ? close() : { stopReason: 'end_turn' }
        },
        report: (_method, params, ofTurn) => void calls.push(['report', (params as { update: unknown }).update, ofTurn]),
        beginTurn: async (_sessionId, cause) => {
          calls.push(['begin', cause])
          return takes
        },
        endTurn: (_sessionId, result) => void calls.push(['end', result]),
        endPrompt: (_sessionId, result) => void calls.push(['endPrompt', result]),
        quit: () => void calls.push(['quit']),
      }),
    )
    const tell = (type: string, data: Record<string, unknown> = {}, agentId?: string) =>
      dialect.observe!(EVENT, { sessionId: 's', type, data, ...(agentId ? { agentId } : {}) })
    const update = (value: Record<string, unknown>, agentId?: string) =>
      dialect.observe!('session/update', { sessionId: 's', update: { ...value, ...(agentId ? mark(agentId) : {}) } })
    const prompt = () => dialect.prompt!({ sessionId: 's', prompt: [] })
    /** What was called since the last look. */
    const seen = async (wait = 0) => {
      await vi.advanceTimersByTimeAsync(wait)
      return calls.splice(0)
    }
    return { dialect, tell, update, prompt, seen, answer: (result: unknown = { stopReason: 'end_turn' }) => dialect.goesOn!('s', result)! }
  }
  type Copilot = ReturnType<typeof speaking>
  /** A prompt that was answered in full. */
  const over = async ({ prompt, tell, answer, dialect, seen }: Copilot) => {
    prompt()
    tell('assistant.turn_start')
    tell('assistant.idle')
    tell('session.idle')
    await answer()
    dialect.ended!('s')
    await seen()
  }
  /** What became of each subagent, by what is reported of it. */
  const states = (calls: unknown[][]) =>
    calls.flatMap(([what, update]) => {
      const { sessionId, state } = (what === 'report' ? update : {}) as { sessionId?: string; state?: Record<string, unknown> }
      return state ? [[sessionId, state.state === 'idle' ? (state.stopReason ?? state.error) : state.state]] : []
    })

  it.each([
    [false, true],
    [true, false],
  ])('are asked for, by a person who is there unless the session is unattended: %s', (unattended, interactive) => {
    const { initialize } = copilotDialect(dialectIo({ unattended }))
    const asked = initialize!({ protocolVersion: 1, clientCapabilities: { terminal: false, _meta: { other: 1 } } })
    expect(asked).toMatchObject({ protocolVersion: 1, clientCapabilities: { terminal: false, _meta: { other: 1 } } })
    const { _meta } = (asked as { clientCapabilities: { _meta: Record<string, unknown> } }).clientCapabilities
    expect(_meta['github.com/copilot']).toEqual({
      interactive,
      events: expect.arrayContaining(['assistant.turn_start', 'session.idle', 'subagent.started', 'system.notification']),
    })
  })

  it('of a session that Latch sent no prompt yet are its history, in which a subagent’s words are not the session’s', async () => {
    const { tell, update, seen } = speaking()
    expect(update(text('said by a subagent', 'm1'), 'a')).toBe(true)
    expect(tell('assistant.turn_start')).toBe(true)
    expect(update(text('said by the session', 'm2'))).toBe(false)
    expect(await seen()).toEqual([])
  })

  it('add up what the turn’s requests used, its subagents’ included, where the answer counts the whole session', async () => {
    const { prompt, tell, answer } = speaking()
    prompt()
    tell('assistant.turn_start')
    tell('assistant.usage', used)
    tell('subagent.started', started('c1', 'one'), 'a')
    tell('assistant.usage', used, 'a')
    tell('subagent.completed', {}, 'a')
    await expect(answer({ stopReason: 'end_turn', usage: { inputTokens: 9_000 } })).resolves.toEqual({
      stopReason: 'end_turn',
      usage: { ...usage, inputTokens: 200, outputTokens: 10, cachedReadTokens: 80 },
    })
  })

  describe('of a turn it began by itself', () => {
    it('open it as the timer’s, and close it with what it used', async () => {
      const copilot = speaking()
      copilot.prompt()
      copilot.tell('session.schedule_created', { id: 1 })
      await copilot.answer()
      copilot.dialect.ended!('s')
      expect(copilot.dialect.working).toBe(true)
      copilot.tell('assistant.turn_start')
      copilot.tell('assistant.usage', used)
      copilot.tell('session.schedule_cancelled', { id: 1 })
      copilot.tell('assistant.idle')
      expect(await copilot.seen()).toEqual([['begin', 'timer']])
      copilot.tell('session.idle')
      expect(await copilot.seen()).toEqual([['end', { stopReason: 'end_turn', usage }]])
      expect(copilot.dialect.working).toBe(false)
    })

    it.each([
      ['background', 'shell_completed'],
      ['background', 'agent_idle'],
      ['other', 'new_inbox_message'],
    ])('open it as %s after the notification %s, with the call it reads the result by', async (cause, type) => {
      const copilot = speaking()
      await over(copilot)
      copilot.tell('system.notification', { kind: { type } })
      expect(copilot.update({ sessionUpdate: 'tool_call', toolCallId: 'read' })).toBe(false)
      copilot.tell('assistant.turn_start')
      expect(await copilot.seen()).toEqual([['begin', cause]])
    })

    it('that Latch does not take show nothing of it, and end it by a command that asks no model', async () => {
      const copilot = speaking({ takes: false })
      await over(copilot)
      copilot.tell('assistant.turn_start')
      copilot.update(text('unseen', 'm1'), 'a')
      // What is said before Latch answers is marked as that turn's, for the runtime to drop.
      expect(await copilot.seen()).toEqual([
        ['begin', 'other'],
        ['report', expect.objectContaining({ sessionId: 'a', state: { state: 'running' } }), true],
        ['report', expect.objectContaining(text('unseen', 'm1')), true],
        ['session/prompt', '/usage'],
      ])
      expect(copilot.update(text('Session Usage: 3'))).toBe(true)
      copilot.update(text('unseen too', 'm2'), 'a')
      copilot.tell('subagent.completed', {}, 'a')
      copilot.tell('assistant.idle', { aborted: true })
      expect(await copilot.seen()).toEqual([['end', undefined]])
    })

    it('are stopped the same way, and with the session where a subagent goes on', async () => {
      const copilot = speaking()
      await over(copilot)
      copilot.tell('assistant.turn_start')
      copilot.tell('subagent.started', started('c1', 'one'), 'a')
      await copilot.seen()
      copilot.dialect.cancelled!('s')
      copilot.dialect.cancelled!('s')
      copilot.tell('assistant.idle', { aborted: true })
      expect(await copilot.seen(299)).toEqual([['session/prompt', '/usage']])
      const calls = await copilot.seen(1)
      expect(calls.map(([what]) => what)).toEqual(['session/close', 'report', 'quit', 'end'])
      expect(states(calls)).toEqual([['a', 'cancelled']])
      expect(calls.at(-1)).toEqual(['end', { stopReason: 'cancelled', usage: undefined }])
    })
  })

  describe('after the person stopped a prompt', () => {
    const stopped = async (options?: Parameters<typeof speaking>[0]) => {
      const copilot = speaking(options)
      copilot.prompt()
      copilot.tell('assistant.turn_start')
      copilot.tell('subagent.started', started('c1', 'one'), 'a')
      await copilot.seen()
      copilot.dialect.cancelled!('s')
      const settledAs = vi.fn()
      void copilot.answer({ stopReason: 'cancelled' }).then(settledAs)
      copilot.tell('assistant.idle', { aborted: true })
      return { ...copilot, settledAs }
    }

    it('keep the turn open for the moment its subagents take to end, however they say so', async () => {
      const { tell, seen, settledAs } = await stopped()
      expect(await seen(100)).toEqual([])
      expect(settledAs).not.toHaveBeenCalled()
      tell('subagent.completed', {}, 'a')
      expect(states(await seen())).toEqual([['a', 'cancelled']])
      expect(settledAs).toHaveBeenCalledExactlyOnceWith({ stopReason: 'cancelled', usage: undefined })
    })

    it('close the session, and with it the process, where a subagent goes on', async () => {
      const { seen, settledAs } = await stopped()
      expect(states(await seen(299))).toEqual([])
      const calls = await seen(1)
      expect(calls.map(([what]) => what)).toEqual(['session/close', 'report', 'quit'])
      expect(states(calls)).toEqual([['a', 'cancelled']])
      expect(settledAs).toHaveBeenCalledOnce()
    })

    it('never call it stopped where the session cannot be closed', async () => {
      const { seen, settledAs } = await stopped({ close: () => Promise.reject(new Error('no')) })
      expect((await seen(60_000)).map(([what]) => what)).toEqual(['session/close'])
      expect(settledAs).not.toHaveBeenCalled()
    })
  })

  describe('at the end of its reply', () => {
    const replied = async (copilot: Copilot) => {
      copilot.prompt()
      copilot.tell('assistant.turn_start')
      copilot.tell('assistant.idle')
      await copilot.seen()
      return copilot
    }

    it('end the turn where only a command in the background runs on, for which the process is kept', async () => {
      const { seen, dialect, tell } = await replied(speaking())
      expect(await seen(999)).toEqual([])
      expect(await seen(1)).toEqual([['endPrompt', { stopReason: 'end_turn', usage: undefined }]])
      dialect.ended!('s')
      expect(dialect.working).toBe(true)
      await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60_000)
      expect(dialect.working).toBe(false)
      tell('session.idle')
      expect(await seen(10_000)).toEqual([])
    })

    it('leave it open for a subagent, one just written to included, and for a result it goes on with', async () => {
      const { seen, tell } = await replied(speaking())
      // One that was written to begins some milliseconds later.
      tell('assistant.turn_start', {}, 'a')
      expect(states(await seen(5_000))).toEqual([['a', 'running']])
      tell('system.notification', { kind: { type: 'agent_idle', agentId: 'a' } })
      expect(states(await seen(500))).toEqual([['a', 'end_turn']])
      tell('assistant.turn_start')
      tell('assistant.idle')
      tell('system.notification', { kind: { type: 'shell_completed' } })
      expect(await seen(5_000)).toEqual([])
    })

    it('say nothing of a turn that asked no model, which its answer ends', async () => {
      const copilot = speaking()
      copilot.prompt()
      copilot.tell('assistant.idle')
      expect(await copilot.seen(5_000)).toEqual([])
      await expect(copilot.answer()).resolves.toEqual({ stopReason: 'end_turn', usage: undefined })
    })
  })

  describe('of an error', () => {
    it.each([
      ['query', RPC.internal],
      ['authentication', RPC.authRequired],
    ])('make it what the turn ends with, its kind %s and what was used till then included', async (errorType, code) => {
      const copilot = speaking()
      copilot.prompt()
      copilot.tell('assistant.turn_start')
      copilot.tell('assistant.usage', used)
      copilot.tell('session.error', { errorType, message: '400 no such model' })
      expect(copilot.update(text('Error: 400 no such model'))).toBe(true)
      const error: unknown = await copilot.answer().catch((reason: unknown) => reason)
      expect(error).toBeInstanceOf(RpcError)
      expect(error).toMatchObject({ code, message: '400 no such model', data: { usage } })
      expect(await copilot.seen()).toEqual([])
    })

    it('that it went on after make a warning of it', async () => {
      const copilot = speaking()
      copilot.prompt()
      copilot.tell('assistant.turn_start')
      copilot.tell('session.error', { message: 'limit reached' })
      copilot.tell('assistant.turn_start')
      expect(await copilot.seen()).toEqual([
        ['report', { sessionUpdate: 'notice', severity: 'warning', title: 'limit reached' }, undefined],
      ])
      await expect(copilot.answer()).resolves.toMatchObject({ stopReason: 'end_turn' })
    })
  })

  it('leave its own lines apart from the reply, each once, and the one about a stop out', async () => {
    const { prompt, update, seen } = speaking()
    prompt()
    const retrying = text('Info: Request failed due to a transient API error. Retrying...')
    expect([retrying, retrying, text('Warning: slow\ntoday'), text('Info: Operation cancelled by user')].map(line => update(line))).toEqual(
      Array(4).fill(true),
    )
    expect([text('Info: said by its model', 'm1'), text('Session Usage: 3'), text('Info:')].map(line => update(line))).toEqual(
      Array(3).fill(false),
    )
    expect((await seen()).map(([, notice]) => notice)).toEqual([
      { sessionUpdate: 'notice', severity: 'info', title: 'Request failed due to a transient API error. Retrying...' },
      { sessionUpdate: 'notice', severity: 'warning', title: 'slow\ntoday' },
    ])
  })

  it.each([
    [{ success: true, outcome: 'applied' }, 'completed'],
    [{ success: true }, 'completed'],
    [{ success: true, outcome: 'cancelled' }, 'cancelled'],
    [{ success: false, error: 'too long' }, 'failed'],
  ])('of a compaction %j are ACP’s own', async (complete, status) => {
    const { prompt, tell, seen } = speaking()
    prompt()
    tell('session.compaction_start', { compactionAttemptId: 'k' })
    tell('session.compaction_complete', { compactionAttemptId: 'k', ...complete })
    const update = { sessionUpdate: 'compaction_update', compactionId: 'k' }
    expect((await seen()).map(([, said]) => said)).toEqual([
      update,
      { ...update, status, ...('error' in complete ? { error: 'too long' } : {}) },
    ])
  })

  it('keep the process for a timer until the person stops, and again after their next message', async () => {
    const copilot = speaking()
    copilot.prompt()
    copilot.tell('session.schedule_created', { id: 1 })
    copilot.tell('session.idle')
    expect(copilot.dialect.working).toBe(true)
    copilot.dialect.cancelled!('s')
    expect(copilot.dialect.working).toBe(false)
    copilot.prompt()
    expect(copilot.dialect.working).toBe(true)
  })
})

describe('a session of Copilot', () => {
  const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`
  const event = (type: string, data: Record<string, unknown> = {}, agentId?: string) => ({
    notify: { method: EVENT, params: { sessionId: '$SESSION', type, data, ...(agentId ? { agentId } : {}) } },
  })
  const says = (agentId: string, value: string) => ({ update: { ...text(value, `m-${value}`), ...mark(agentId) } })
  const called = (toolCallId: string, status: string, more: Record<string, unknown> = {}, agentId?: string) => ({
    update: {
      sessionUpdate: status === 'pending' ? 'tool_call' : 'tool_call_update',
      toolCallId,
      status,
      ...more,
      ...(agentId ? mark(agentId) : {}),
    },
  })
  const task = (toolCallId: string, name: string, mode = 'sync', agentId?: string) =>
    called(
      toolCallId,
      'pending',
      {
        title: `Do ${name}`,
        kind: 'other',
        rawInput: { description: `Do ${name}`, prompt: `Please do ${name}`, agent_type: 'general-purpose', name, mode },
      },
      agentId,
    )
  const MODES = ['agent', 'plan'].map(mode => `https://agentclientprotocol.com/protocol/session-modes#${mode}`)
  const open = async () => {
    const env = {
      FAKE_ACP_CONFIG: 'options',
      FAKE_ACP_CAPS: 'load,close',
      FAKE_ACP_MODES: MODES.join(','),
      FAKE_ACP_INITIAL_MODE: MODES[0]!,
    }
    const fixture = await fakeAgent(env, { cancelGraceMs: 5_000 }, { presetId: 'copilot' })
    return { ...fixture, bridge: await fixture.open() }
  }
  const row = ({ role, text: said, subagent, state }: Message): unknown =>
    subagent
      ? {
          title: subagent.title,
          role: subagent.role,
          status: subagent.status,
          ...(subagent.async ? { async: true } : {}),
          ...(subagent.result ? { result: subagent.result } : {}),
          steps: subagent.steps.map(row),
        }
      : role === 'tool'
        ? `${state}: ${said}`
        : said

  it('has a row for each of its subagents, told apart by the calls that started them, with what each did', async () => {
    const { bridge, start } = await open()
    const id = await start(
      bridge,
      steps(
        event('assistant.turn_start'),
        task('c1', 'one', 'background'),
        task('c2', 'two', 'sync'),
        // The second says first that it began.
        event('subagent.started', started('c2', 'two'), 'b'),
        event('subagent.started', started('c1', 'one', { executionMode: 'background' }), 'a'),
        says('a', 'I am one'),
        says('b', 'I am two'),
        task('c3', 'three', 'sync', 'b'),
        event('subagent.started', started('c3', 'three', { parentId: 'b' }), 'c'),
        says('c', 'I am three'),
        event('subagent.completed', {}, 'c'),
        called('c3', 'completed', { rawOutput: { content: 'three is done' } }, 'b'),
        event('subagent.completed', {}, 'b'),
        called('c2', 'completed', { rawOutput: { content: 'two is done' } }),
        called('c1', 'completed', { rawOutput: { content: 'Agent started in background with agent_id: a' } }),
        event('system.notification', { kind: { type: 'agent_idle', agentId: 'a' } }),
        called('w', 'pending', { title: 'write_agent', kind: 'edit', rawInput: { agent_id: 'a', message: 'and the tests' } }),
        called('w', 'completed'),
        event('assistant.turn_start', {}, 'a'),
        says('a', 'tests too'),
        event('system.notification', { kind: { type: 'agent_idle', agentId: 'a' } }),
        { say: 'all done' },
        event('session.idle'),
      ),
    )
    const detail = await settled(bridge, id)
    expect(detail.messages.slice(1).map(row)).toEqual([
      {
        title: 'Do one',
        role: 'general-purpose',
        status: 'done',
        async: true,
        steps: ['I am one', 'and the tests', 'tests too'],
      },
      {
        title: 'Do two',
        role: 'general-purpose',
        status: 'done',
        result: 'two is done',
        steps: ['I am two', { title: 'Do three', role: 'general-purpose', status: 'done', result: 'three is done', steps: ['I am three'] }],
      },
      'all done',
    ])
  })

  it('says which of its subagents asks for approval', async () => {
    const { bridge, start } = await open()
    const options = [
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject_once', kind: 'reject_once', name: 'Deny' },
    ]
    const toolCall = {
      toolCallId: 'c2',
      title: 'touch made.txt',
      kind: 'execute',
      status: 'pending',
      rawInput: { command: 'touch made.txt' },
    }
    const id = await start(
      bridge,
      steps(
        event('assistant.turn_start'),
        task('c1', 'one'),
        event('subagent.started', started('c1', 'one'), 'a'),
        called('c2', 'pending', { title: 'touch made.txt', kind: 'execute' }, 'a'),
        { request: { method: 'session/request_permission', params: { sessionId: '$SESSION', toolCall, options } } },
        event('subagent.completed', {}, 'a'),
      ),
    )
    const [asked] = (await until(bridge, id, detail => detail.approvals.length > 0)).approvals
    expect(asked).toMatchObject({ subagent: 'Do one' })
    await bridge.decide(asked!.id, 'allow')
    expect(assistantText(await settled(bridge, id))).toContain('allow_once')
  })

  it('ends with its process where a stop leaves a subagent at work, and goes on in another', async () => {
    const { bridge, start, prompt, log } = await open()
    const id = await start(
      bridge,
      steps(
        event('assistant.turn_start'),
        task('c1', 'one'),
        event('subagent.started', started('c1', 'one'), 'a'),
        says('a', 'I began'),
        { later: [{ wait: 100 }, says('a', 'I go on'), { wait: 100 }, says('a', 'and on')], after: 100 },
        { wait: 5_000 },
      ),
    )
    await until(bridge, id, detail => detail.messages.some(message => message.subagent?.steps.length))
    await bridge.cancel(id)
    const detail = await settled(bridge, id)
    expect(detail.summary.runOutcome).toBe('cancelled')
    expect(detail.messages[1]?.subagent).toMatchObject({ status: 'cancelled' })
    const received = async (method: string) => (await log()).filter(entry => entry.event === 'recv' && entry.method === method)
    const [closed] = await received('session/close')
    await vi.waitFor(() => expect(alive(closed!.pid)).toBe(false))
    await prompt(bridge, id, 'echo again')
    expect(assistantText(await settled(bridge, id))).toContain('again')
    const [first, second] = await received('session/prompt')
    expect([first!.pid === closed!.pid, second!.pid === closed!.pid]).toEqual([true, false])
    expect(systemText(await bridge.detail(id))).toBe('')
  })

  it('fails the turn whose model did, and shows what a timer of its own begins, with the turn’s own use', async () => {
    const { bridge, start, prompt } = await open()
    const failing = steps(
      event('assistant.turn_start'),
      event('session.error', { errorType: 'query', message: '400 no such model' }),
      { update: text('Error: 400 no such model') },
      event('session.idle'),
    )
    const id = await start(bridge, failing, { ownTurns: true })
    const failed = await settled(bridge, id)
    expect(failed.summary.status).toBe('failed')
    expect([systemText(failed), assistantText(failed)]).toEqual(['Fake 返回错误：400 no such model', ''])
    const timer = steps(event('session.schedule_created', { id: 1 }), { say: 'set' }, event('session.idle'), {
      later: [event('assistant.turn_start'), event('assistant.usage', used), { say: 'time is up' }, event('session.idle')],
      after: 100,
    })
    await prompt(bridge, id, timer, { ownTurns: true })
    const detail = await until(bridge, id, item => item.summary.status === 'idle' && assistantText(item).includes('time is up'))
    const opened = detail.messages.find(message => message.ownTurn)
    expect(opened).toMatchObject({
      ownTurn: { cause: 'timer' },
      turn: { usage: { inputTokens: 100, outputTokens: 5, cacheReadTokens: 40 } },
    })
  })
})
