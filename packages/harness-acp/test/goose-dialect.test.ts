import { describe, expect, it, vi } from 'vitest'
import { RpcError } from '../src/protocol.ts'
import type { SteerInput } from '../src/wires/dialect.ts'
import { gooseDialect } from '../src/wires/dialects/goose.ts'
import { ForkRefused } from '../src/wires/types.ts'
import { dialectIo } from './helpers/dialect-io.ts'
import { fakeAgent, passesFor, settled, until } from './helpers/fake-bridge.ts'

const STEER = '_goose/unstable/session/steer'
const EXPORT = '_goose/unstable/session/export'
const text = (value: string) => [{ type: 'text', text: value }]

function speaking(answers: Record<string, unknown> = {}) {
  const sent: Array<[string, Record<string, unknown>]> = []
  /** What the dialect reported: the session, then the update. */
  const told: Array<[string, Record<string, unknown>]> = []
  const dialect = gooseDialect(
    dialectIo({
      async request(method, params) {
        sent.push([method, params as Record<string, unknown>])
        const answer = answers[method]
        const result = await (typeof answer === 'function' ? (answer as (params: unknown) => unknown)(params) : answer)
        if (result instanceof Error) throw result
        return result ?? {}
      },
      report: (_method, params) => {
        const { sessionId, update: report } = params as { sessionId: string; update: Record<string, unknown> }
        told.push([sessionId, report])
      },
    }),
  )
  const update = (report: Record<string, unknown>) => dialect.observe!('session/update', { sessionId: 's', update: report })
  return {
    dialect,
    sent,
    told,
    update,
    run: (activeRunId: string | null) => update({ sessionUpdate: 'session_info_update', _meta: { goose: { activeRunId } } }),
    took: (messageId: string, steer = true) =>
      update({ sessionUpdate: 'user_message_chunk', content: text('x')[0], messageId, _meta: { goose: { messageId, steer } } }),
    steer: (timeoutMs = 5_000, more: Partial<SteerInput> = {}) =>
      dialect.steer!({ sessionId: 's', prompt: text('also this'), timeoutMs, ...more }),
  }
}

describe('what goose offers beside ACP', () => {
  it('is taken from the versions it was run on, and from no other program', () => {
    const support = (agentInfo: unknown) => speaking().dialect.support({ agentInfo })
    expect(support({ name: 'goose', version: '1.57.0' })).toEqual({ steer: true, steerAttachments: true, fork: true, rename: true })
    for (const other of [{ name: 'goose', version: '1.56.9' }, { name: 'goose' }, { name: 'other', version: '1.57.0' }, undefined])
      expect(support(other)).toEqual({})
  })

  it('names a session by its own request', async () => {
    const { dialect, sent } = speaking()
    await dialect.rename!('s', 'Notes', 1_000)
    expect(sent).toEqual([['_goose/unstable/session/rename', { sessionId: 's', title: 'Notes' }]])
  })
})

/** What goose 1.57.0 keeps of a subagent, as far as it was seen in a real run. */
const FIRST = { role: 'user', content: text('Subagent ID: kid\n\nCount'), metadata: { userVisible: true } }
const call = (id: string, name: string, input: Record<string, unknown>, said?: string) => ({
  role: 'assistant',
  content: [...(said ? text(said) : []), { type: 'toolRequest', id, toolCall: { status: 'success', value: { name, arguments: input } } }],
  metadata: { userVisible: true },
})
const confirms = (id: string, permission?: string) => ({
  role: permission ? 'user' : 'assistant',
  content: [{ type: 'actionRequired', data: { actionType: permission ? 'toolConfirmationResponse' : 'toolConfirmation', id, permission } }],
  metadata: { userVisible: !permission },
})
const gave = (id: string, value: string, isError = false) => ({
  role: 'user',
  content: [{ type: 'toolResponse', id, toolResult: { status: 'success', value: { content: text(value), isError } } }],
  metadata: { userVisible: true },
})
const HIDDEN = { role: 'user', content: text('<turn-context>'), metadata: { userVisible: false } }

describe('the subagents of goose', () => {
  /** A turn whose session started these, with what each one's record holds: a test may add to it. */
  function delegating(...ids: string[]) {
    const records = new Map<string, unknown[]>(ids.map(id => [id, [FIRST, HIDDEN]]))
    const goose = speaking({
      [EXPORT]: ({ sessionId }: { sessionId: string }) => ({ data: JSON.stringify({ conversation: records.get(sessionId) }) }),
    })
    goose.dialect.prompt!({ sessionId: 's', prompt: [] })
    for (const id of ids) {
      goose.update({ sessionUpdate: 'tool_call', toolCallId: `call_${id}`, title: 'delegate', rawInput: { instructions: 'Count' } })
      goose.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: `call_${id}`,
        status: 'completed',
        content: [{ type: 'content', content: text(`Delegated to subagent ${id}`)[0] }],
        _meta: { goose: { subagentSessionId: id } },
      })
    }
    return {
      ...goose,
      records,
      does: (id: string, ...messages: unknown[]) => void records.get(id)!.push(...messages),
      notice: (message: string) =>
        goose.dialect.observe!('_goose/unstable/session/update', {
          sessionId: 's',
          update: { sessionUpdate: 'status_message', status: { type: 'notice', message } },
        }),
      asks: (toolCall: Record<string, unknown>) =>
        goose.dialect.asker!('session/request_permission', { sessionId: 's', toolCall: { kind: 'other', status: 'pending', ...toolCall } }),
      ends: (result: unknown = { stopReason: 'end_turn' }) => goose.dialect.goesOn!('s', result),
    }
  }
  const SHELL = { command: 'npm test' }

  it('asks for the news that tell when one is over', () => {
    const params = { protocolVersion: 1, clientCapabilities: { terminal: false, _meta: { other: true } } }
    expect(speaking().dialect.initialize!(params)).toEqual({
      protocolVersion: 1,
      clientCapabilities: { terminal: false, _meta: { other: true, goose: { customNotifications: true } } },
    })
  })

  it('shows its work from its own record, told once each, and what it handed back', async () => {
    const goose = delegating('kid')
    goose.does('kid', call('c1', 'shell', SHELL, 'Running them.'), confirms('c1'))
    // goose asks under an ID of its own that stands nowhere else.
    expect(await goose.asks({ toolCallId: 'fresh', title: 'shell · npm test', rawInput: SHELL })).toEqual({
      sessionId: 'kid',
      toolCallId: 'c1',
    })
    goose.does('kid', confirms('c1', 'allow_once'), gave('c1', '12 passing'), call('c2', 'recipe__final_output', { summary: 'All pass' }))
    goose.does('kid', gave('c2', 'Final output successfully collected.'), {
      role: 'assistant',
      content: text('{"summary":"All pass"}'),
      metadata: { userVisible: true },
    })
    expect(goose.notice('Running subagent kid (Count)')).toBe(true)
    goose.notice('Subagent kid completed')
    expect(await goose.ends()).toEqual({ stopReason: 'end_turn' })
    expect(goose.told).toEqual([
      ['kid', { sessionUpdate: 'agent_message_chunk', content: text('Running them.')[0] }],
      [
        'kid',
        { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'shell', title: 'shell · npm test', rawInput: SHELL, status: 'pending' },
      ],
      ['kid', { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress' }],
      [
        'kid',
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c1',
          status: 'completed',
          content: [{ type: 'content', content: text('12 passing')[0] }],
        },
      ],
      [
        'kid',
        expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: 'c2', title: 'recipe: final output', status: 'in_progress' }),
      ],
      ['kid', expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'completed' })],
      ['s', { sessionUpdate: 'subagent_update', sessionId: 'kid', state: { state: 'idle', stopReason: 'end_turn' }, result: 'All pass' }],
    ])
  })

  it('knows which of several asks, and leaves what the session asks for itself', async () => {
    const goose = delegating('one', 'two')
    goose.does('one', call('c1', 'shell', SHELL), confirms('c1'))
    goose.does('two', call('c1', 'shell', { command: 'ls' }), call('c2', 'shell', SHELL), confirms('c1'), confirms('c2'))
    const request = { title: 'shell · npm test', rawInput: SHELL }
    expect(await goose.asks({ ...request, toolCallId: 'a' })).toEqual({ sessionId: 'one', toolCallId: 'c1' })
    expect(await goose.asks({ ...request, toolCallId: 'b' })).toEqual({ sessionId: 'two', toolCallId: 'c2' })
    // Nobody's: with two at work there is no telling.
    expect(await goose.asks({ ...request, toolCallId: 'c' })).toBeUndefined()
    goose.update({ sessionUpdate: 'tool_call', toolCallId: 'own', title: 'shell · npm test', rawInput: SHELL })
    expect(goose.asks({ ...request, toolCallId: 'own' })).toBeUndefined()
    goose.notice('Subagent two completed')
    // One is left that it can be, whatever its record says.
    expect(await goose.asks({ toolCallId: 'd', title: 'tree', rawInput: {} })).toEqual({ sessionId: 'one' })
  })

  it('ends each one as goose says, and with the turn those it says nothing of', async () => {
    const goose = delegating('one', 'two', 'three')
    goose.notice('Subagent one failed: max turns reached')
    goose.notice('Subagent two completed\n\nAll\npass')
    goose.dialect.cancelled!('s')
    await goose.ends({ stopReason: 'cancelled' })
    const over = (sessionId: string, state: unknown, more = {}) => ['s', { sessionUpdate: 'subagent_update', sessionId, state, ...more }]
    expect(goose.told).toEqual([
      over('one', { state: 'idle', error: { message: 'max turns reached' } }),
      over('two', { state: 'idle', stopReason: 'end_turn' }, { result: 'All\npass' }),
      over('three', { state: 'idle', stopReason: 'cancelled' }),
    ])
    // The turn is over: nothing is read or told any more.
    goose.dialect.ended!('s')
    goose.notice('Subagent three completed')
    expect(goose.told).toHaveLength(3)
  })

  it('goes on without a record that cannot be read', async () => {
    const goose = delegating('kid')
    goose.records.set('kid', [{ role: 1 }])
    expect(await goose.asks({ toolCallId: 'fresh', title: 'shell · npm test', rawInput: SHELL })).toEqual({ sessionId: 'kid' })
    goose.notice('Subagent kid completed')
    await goose.ends()
    expect(goose.told).toEqual([
      ['s', { sessionUpdate: 'subagent_update', sessionId: 'kid', state: { state: 'idle', stopReason: 'end_turn' } }],
    ])
  })

  it('tells its other lines as notices, and a compaction by itself as one', async () => {
    const goose = delegating()
    goose.notice('Exceeded auto-compact threshold of 160k tokens. Performing auto-compaction...')
    goose.notice('Compaction complete')
    goose.notice('Context compacted — earlier messages archived')
    goose.notice('Goal: ship it')
    goose.notice('Stop hook `lint` blocked ending this turn.\nFix the types.')
    goose.notice('Exceeded auto-compact threshold of 160k tokens. Performing auto-compaction...')
    goose.dialect.ended!('s')
    const updates = goose.told.map(([, report]) => report)
    const [first, , , , second] = updates.map(report => report.compactionId)
    expect(updates).toEqual([
      { sessionUpdate: 'compaction_update', compactionId: first, status: 'in_progress' },
      { sessionUpdate: 'compaction_update', compactionId: first, status: 'completed' },
      { sessionUpdate: 'notice', title: 'Goal: ship it' },
      { sessionUpdate: 'notice', title: 'Stop hook `lint` blocked ending this turn.', description: 'Fix the types.' },
      { sessionUpdate: 'compaction_update', compactionId: second, status: 'in_progress' },
      { sessionUpdate: 'compaction_update', compactionId: second, status: 'failed' },
    ])
    expect(second).not.toBe(first)
  })
})

describe('a session of goose that delegates', () => {
  const news = (message: string) => ({
    notify: {
      method: '_goose/unstable/session/update',
      params: { sessionId: '$SESSION', update: { sessionUpdate: 'status_message', status: { type: 'notice', message } } },
    },
  })

  it('has a row for the subagent with what it did, asks in its name, and keeps goose’s own lines apart', async () => {
    passesFor('goose', { name: 'goose', version: '1.57.0' })
    const SHELL = { command: 'npm test' }
    const began = [FIRST, HIDDEN, call('toolu_1', 'shell', SHELL, 'I run them.'), confirms('toolu_1')]
    const ended = [
      ...began,
      confirms('toolu_1', 'allow_once'),
      gave('toolu_1', '3 passing'),
      call('toolu_2', 'recipe__final_output', { summary: 'All three pass.' }),
      gave('toolu_2', 'ok'),
    ]
    const holds = (messages: unknown[]) => ({ data: JSON.stringify({ conversation: messages }) })
    const fixture = await fakeAgent(
      {
        FAKE_ACP_CONFIG: 'options',
        FAKE_ACP_MODES: 'approve,chat',
        // Read as it starts and as it asks, before it has its answer.
        FAKE_ACP_ANSWERS: JSON.stringify({ [EXPORT]: { results: [holds(began), holds(began), holds(ended)] } }),
      },
      {},
      { presetId: 'goose' },
    )
    const bridge = await fixture.open()
    const asks = {
      quiet: true,
      request: {
        method: 'session/request_permission',
        params: {
          sessionId: '$SESSION',
          toolCall: { toolCallId: 'a-new-id', title: 'shell · npm test', kind: 'other', status: 'pending', rawInput: SHELL },
          options: [
            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        },
      },
    }
    const steps = [
      {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          title: 'delegate',
          status: 'pending',
          rawInput: { instructions: 'Run the tests' },
        },
      },
      {
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c1',
          status: 'completed',
          _meta: { goose: { subagentSessionId: 'kid' } },
        },
      },
      news('Running subagent kid…'),
      asks,
      news('Subagent kid completed: All three pass.'),
      news('Grind: 2 rounds left'),
      { say: 'They pass.' },
    ]
    const id = await fixture.start(bridge, `steps ${JSON.stringify(steps)}`)
    const [asked] = (await until(bridge, id, detail => detail.approvals.length === 1)).approvals
    expect(asked).toMatchObject({ subagent: 'Run the tests', toolName: 'shell' })
    await bridge.decide(asked!.id, 'allow')
    const { messages } = await settled(bridge, id)
    expect(messages.slice(1).map(({ role, text: said, state, subagent }) => [role, subagent?.title ?? said, state])).toEqual([
      ['tool', 'Run the tests', 'completed'],
      ['system', 'Fake 提示：Grind: 2 rounds left', undefined],
      ['assistant', 'They pass.', 'completed'],
    ])
    expect(messages[1]!.subagent).toMatchObject({
      status: 'done',
      result: 'All three pass.',
      steps: [
        { role: 'assistant', text: 'I run them.' },
        { role: 'tool', toolName: 'shell', state: 'completed', text: '3 passing', tool: { decision: { outcome: 'allowed' } } },
        { role: 'tool', state: 'completed' },
      ],
    })
  })
})

describe('text added to a turn of goose', () => {
  it('goes to the run it reported, and counts as taken once it comes back as a message', async () => {
    const goose = speaking({ [STEER]: { runId: 'r1', messageId: 'steer_1' } })
    goose.run('r1')
    // Other news of the session says nothing of the run.
    goose.update({ sessionUpdate: 'session_info_update', title: 'x', _meta: { messageCount: 1 } })
    const outcome = goose.steer()
    const settled = vi.fn()
    void outcome.then(settled)
    goose.took('steer_2')
    goose.took('steer_1', false)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(settled).not.toHaveBeenCalled()
    goose.took('steer_1')
    expect(await outcome).toBe('injected')
    expect(goose.sent).toEqual([[STEER, { sessionId: 's', prompt: text('also this'), expectedRunId: 'r1' }]])
  })

  it('counts a message that came before the answer to it', async () => {
    let answer!: (value: unknown) => void
    const goose = speaking({ [STEER]: new Promise(resolve => (answer = resolve)) })
    goose.run('r1')
    const outcome = goose.steer()
    goose.took('steer_1')
    goose.run(null)
    answer({ runId: 'r1', messageId: 'steer_1' })
    expect(await outcome).toBe('injected')
  })

  it('is left for a turn of its own when no run is on, or the run ends without it', async () => {
    const idle = speaking()
    expect(await idle.steer()).toBe('promptRequired')
    expect(idle.sent).toEqual([])

    for (const end of ['report', 'prompt'] as const) {
      const goose = speaking({ [STEER]: { runId: 'r1', messageId: 'steer_1' } })
      goose.run('r1')
      const outcome = goose.steer()
      await new Promise(resolve => setTimeout(resolve, 10))
      if (end === 'report') goose.run(null)
      else goose.dialect.ended!('s')
      expect(await outcome).toBe('promptRequired')
    }

    const over = speaking({ [STEER]: new RpcError(-32602, 'Invalid params', 'no active run to steer') })
    over.run('r1')
    expect(await over.steer()).toBe('promptRequired')
  })

  it('is unknown while goose still holds it when the time is up, and failed when goose refused it', async () => {
    const goose = speaking({ [STEER]: { runId: 'r1', messageId: 'steer_1' } })
    goose.run('r1')
    expect(await goose.steer(20)).toBe('unknown')
    const refused = speaking({ [STEER]: new RpcError(-32603, 'no') })
    refused.run('r1')
    await expect(refused.steer()).rejects.toThrow('no')
  })

  it('goes on being followed past that time, when the row can say so', async () => {
    for (const taken of [true, false]) {
      const goose = speaking({ [STEER]: { runId: 'r1', messageId: 'steer_1' } })
      goose.run('r1')
      const delivery = vi.fn()
      expect(await goose.steer(20, { delivery })).toBe('injected')
      expect(delivery.mock.calls).toEqual([['pending']])
      if (taken) goose.took('steer_1')
      goose.run(null)
      expect(delivery.mock.calls).toEqual([['pending'], [taken ? 'consumed' : 'not-delivered']])
    }
  })
})

describe('a fork of goose’s own record', () => {
  const START = Date.UTC(2026, 0, 1) / 1000
  const user = (second: number, more: Record<string, unknown> = {}, content: unknown[] = text('x')) => ({
    role: 'user',
    created: START + second,
    content,
    metadata: { userVisible: true, agentVisible: true, ...more },
  })
  const reply = (second: number) => ({ role: 'assistant', created: START + second, content: text('y'), metadata: { userVisible: true } })
  const params = { sessionId: 'source', cwd: '/work', mcpServers: [{ name: 'latch' }] }
  /** The time the fork cut the record at, in seconds after `START`. */
  async function cut(conversation: unknown[], beforeMs: number): Promise<number> {
    const { dialect, sent } = speaking({ [EXPORT]: { data: JSON.stringify({ conversation }) }, 'session/fork': { sessionId: 'copy' } })
    expect(await dialect.fork!({ ...params, before: new Date(START * 1000 + beforeMs).toISOString() })).toEqual({ sessionId: 'copy' })
    const [, asked] = sent.at(-1)!
    expect(asked).toEqual({ ...params, _meta: { conversationBefore: expect.any(Number) } })
    return (asked._meta as { conversationBefore: number }).conversationBefore - START
  }

  it('copies the whole record at the end of the session', async () => {
    const { dialect, sent } = speaking({ 'session/fork': { sessionId: 'copy' } })
    expect(await dialect.fork!({ ...params, whole: true, before: 'now' })).toEqual({ sessionId: 'copy' })
    expect(sent).toEqual([['session/fork', params]])
  })

  it('cuts at the second the next turn began, which goose takes with everything after it', async () => {
    const hidden = user(0, { userVisible: false, turnContext: true })
    const added = user(9, { steer: true })
    const result = user(12, {}, [{ type: 'toolResponse' }])
    const record = [user(0), hidden, reply(8), added, result, reply(12), user(20), reply(25), user(40), reply(41)]
    expect(await cut(record, 19_990)).toBe(20)
    expect(await cut(record, 20_100)).toBe(20)
    expect(await cut(record, 12_900)).toBe(20)
    expect(await cut(record, 40_000)).toBe(40)
  })

  it('is refused where one second holds both sides of the cut, or the record does not show it', async () => {
    const refused = async (data: unknown, beforeMs = 5_500) => {
      const { dialect, sent } = speaking({ [EXPORT]: data })
      const forking = dialect.fork!({ ...params, before: new Date(START * 1000 + beforeMs).toISOString() })
      await expect(forking).rejects.toBeInstanceOf(ForkRefused)
      expect(sent.map(([method]) => method)).toEqual([EXPORT])
    }
    const record = (...conversation: unknown[]) => ({ data: JSON.stringify({ conversation }) })
    await refused(record(user(0), reply(5), user(5), reply(8)))
    // The turn within that second may be the last to keep, though its opening message is at or after the time.
    await refused(record(user(0), reply(2), user(5), reply(5), user(9), reply(10)))
    await refused(record(user(0), reply(2)))
    await refused({ data: 'no JSON' })
    await refused({ data: '{}' })
    await refused({})
  })
})
