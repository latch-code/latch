import { describe, expect, it, vi } from 'vitest'
import { readQwenSubagentCall } from '../src/profiles/subagent-calls.ts'
import { RpcError, type ToolFields } from '../src/protocol.ts'
import { qwenDialect } from '../src/wires/dialects/qwen.ts'
import { dialectIo } from './helpers/dialect-io.ts'
import { assistantText, fakeAgent, passesFor, settled, until } from './helpers/fake-bridge.ts'

// What Qwen Code sends (0.27.4), from runs of the program.
const INPUT = { prompt: 'Run them all.', description: 'Run the tests', subagent_type: 'general-purpose' }
const text = (value: string) => ({ type: 'text', text: value })
const said = (value: string) => [{ type: 'content', content: text(value) }]
/** The marks of what a subagent does: whose call started it. */
const of = (starter: string) => ({
  parentToolCallId: starter,
  subagentType: 'general-purpose',
  agent: { agentName: '/root/general-purpose', depth: 1, kind: 'subagent' },
})
const says = (value: string, meta?: object) => ({
  sessionUpdate: 'agent_message_chunk',
  content: text(value),
  ...(meta ? { _meta: meta } : {}),
})
const call = (toolCallId: string, toolName: string, more: object = {}, meta: object = {}) => ({
  sessionUpdate: 'tool_call',
  toolCallId,
  status: 'pending',
  title: toolName,
  kind: 'other',
  content: [],
  locations: [],
  rawInput: {},
  ...more,
  _meta: { toolName, provenance: 'builtin', ...meta },
})
const changed = (toolCallId: string, toolName: string, more: object, meta: object = {}) => ({
  sessionUpdate: 'tool_call_update',
  toolCallId,
  ...more,
  _meta: { toolName, ...meta },
})
const times = (toolCallId: string, more: object = {}) => ({
  sessionUpdate: 'tool_call_update',
  toolCallId,
  _meta: { toolLifecycle: { v: 1, kind: 'tool', callId: toolCallId, phase: 'started', ...more } },
})
const usage = { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, durationMs: 7 }
const outcome = (status: string, executionMode = 'foreground') => ({
  type: 'task_execution',
  subagentName: 'general-purpose',
  executionMode,
  status,
})
const LAUNCHED = said(
  'Background agent launched successfully.\ntask_id: general-purpose-call_1 (internal ID — do not mention to the user. Use send_message to continue this agent, or task_stop to cancel.)\nThe agent is working in the background.',
)
const launch = changed('call_1', 'agent', { status: 'completed', content: LAUNCHED, rawOutput: outcome('background', 'background') })
const over = (status: string, more: object = {}) =>
  says(`Background agent "general-purpose: Run the tests" ${status}.`, {
    source: 'background_task_completed',
    qwenDiscreteMessage: true,
    backgroundTask: { taskId: 'general-purpose-call_1', status, kind: 'agent', toolUseId: 'call_1', ...more },
  })

describe('the subagents of Qwen Code', () => {
  function speaking(version = '0.27.4', answer: unknown = {}) {
    const told: Array<[string, unknown]> = []
    const sent: Array<[string, unknown]> = []
    const dialect = qwenDialect(
      dialectIo({
        report: (_method, params) => {
          const { sessionId, update } = params as { sessionId: string; update: unknown }
          told.push([sessionId, update])
        },
        request(method, params) {
          sent.push([method, params])
          return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)
        },
      }),
    )
    void dialect.support({ agentInfo: { name: 'qwen-code', version } })
    /** Whether the dialect dealt with it. */
    const update = (value: object, sessionId = 's') => dialect.observe!('session/update', { sessionId, update: value }) === true
    return {
      dialect,
      told,
      sent,
      update,
      /** What was said of one of them since the last call. */
      news: () => told.splice(0),
      asks: (toolCallId: string, sessionId = 's') =>
        dialect.asker!('session/request_permission', { sessionId, toolCall: { toolCallId, _meta: { toolName: 'run_shell_command' } } }),
      works: (...sessions: object[]) => dialect.observe!('qwen/notify/channel/active-work', { v: 1, sessions }),
    }
  }

  it('do their work under an ID of their own, and what the session does stays its own', () => {
    const qwen = speaking()
    expect(qwen.update(call('call_1', 'agent', { status: 'in_progress', rawInput: INPUT }))).toBe(false)
    const reply = says('Running them.', of('call_1'))
    const shell = call('call_2', 'run_shell_command', { rawInput: { command: 'npm test' } }, of('call_1'))
    const done = changed('call_2', 'run_shell_command', { status: 'completed', content: said('12 passing') }, of('call_1'))
    for (const update of [reply, shell, done]) expect(qwen.update(update)).toBe(true)
    expect(qwen.news()).toEqual([
      ['s/call_1', reply],
      ['s/call_1', shell],
      ['s/call_1', done],
    ])
    // What its model used counts for the turn, and one session's subagent is not another's.
    expect(qwen.update(says('', { ...usage, ...of('call_1') }))).toBe(false)
    expect(qwen.asks('call_2')).toEqual({ sessionId: 's/call_1' })
    expect(qwen.asks('call_2', 'other')).toBeUndefined()
    // Lines on the starting call, and times without a mark: nothing for a row.
    const progress = { status: 'in_progress', content: said('Shell: npm test') }
    expect(qwen.update(changed('call_1', 'agent', progress, { subagentProgress: true }))).toBe(true)
    expect(qwen.update(times('call_1'))).toBe(true)
    expect(qwen.news()).toEqual([])
    // Over, its calls are forgotten: the session may use an ID again.
    expect(qwen.update(changed('call_1', 'agent', { status: 'completed', rawOutput: outcome('completed') }))).toBe(false)
    expect(qwen.asks('call_2')).toBeUndefined()
  })

  it('keep to the call that is running where the session uses an ID again', () => {
    const qwen = speaking()
    qwen.update(call('call_1', 'agent', { rawInput: INPUT }))
    qwen.update(call('call_2', 'run_shell_command', {}, of('call_1')))
    qwen.update(call('call_2', 'run_shell_command'))
    expect(qwen.asks('call_2')).toBeUndefined()
  })

  it('are left as they come in a record it tells again, and from a version nobody has run', () => {
    const mark = of('call_1')
    expect(speaking().update(says('Running them.', { ...mark, timestamp: 1 }))).toBe(false)
    const old = speaking('0.26.7')
    expect(old.update(says('Running them.', mark))).toBe(false)
    expect(old.news()).toEqual([])
  })

  it('can be stopped alone, by the name Qwen Code gives them', async () => {
    const qwen = speaking()
    qwen.update(call('call_1', 'agent', { status: 'in_progress', rawInput: INPUT }))
    qwen.update(call('call_2', 'run_shell_command', {}, of('call_1')))
    expect(qwen.dialect.stopSubagent!('s/call_1')).toBe(false)
    qwen.news()
    for (const phase of ['started', 'ended']) qwen.update(times('call_2', { subagentId: 'general-purpose-call_1', phase }))
    expect(qwen.news()).toEqual([['s', { sessionUpdate: 'subagent_update', sessionId: 's/call_1', capabilities: { cancel: {} } }]])
    expect(qwen.dialect.stopSubagent!('s/call_1')).toBe(true)
    expect(qwen.sent).toEqual([
      ['qwen/control/session/task/cancel', { sessionId: 's', taskId: 'general-purpose-call_1', taskKind: 'agent' }],
    ])
    expect(qwen.dialect.activeSubagent!('s/call_1')).toBe(false)
    qwen.update(changed('call_1', 'agent', { status: 'completed', rawOutput: outcome('cancelled') }))
    expect(qwen.dialect.stopSubagent!('s/call_1')).toBe(false)
    expect(qwen.dialect.stopSubagent!('s')).toBe(false)
    // A stop it does not take changes nothing.
    const failing = speaking('0.27.4', new RpcError(-32601, 'no such method'))
    failing.update(launch)
    expect(failing.dialect.stopSubagent!('s/call_1')).toBe(true)
    await Promise.resolve()
    expect(failing.dialect.activeSubagent!('s/call_1')).toBe(true)
  })

  it('go on in the background until the session says how one ended', () => {
    for (const [status, state] of [
      ['completed', { state: 'idle', stopReason: 'end_turn' }],
      ['cancelled', { state: 'idle', stopReason: 'cancelled' }],
      ['failed', { state: 'idle', error: 'failed' }],
    ] as const) {
      const qwen = speaking()
      qwen.update(call('call_1', 'agent', { status: 'in_progress', rawInput: { ...INPUT, run_in_background: true } }))
      expect(qwen.update(launch)).toBe(false)
      const row = { sessionUpdate: 'subagent_update', sessionId: 's/call_1', observability: 'envelope' }
      expect(qwen.news()).toEqual([['s', { ...row, capabilities: { cancel: {} } }]])
      expect(qwen.dialect.activeSubagent!('s/call_1')).toBe(true)
      // Another's end, and that of a command, are not its own.
      qwen.update(over(status, { toolUseId: 'call_9' }))
      qwen.update(over(status, { kind: 'shell' }))
      expect(qwen.dialect.activeSubagent!('s/call_1')).toBe(true)
      qwen.news()
      qwen.update(over(status))
      expect(qwen.news().filter(([, update]) => (update as { sessionId?: string }).sessionId === 's/call_1')).toEqual([
        ['s', { ...row, state }],
      ])
      expect(qwen.dialect.activeSubagent!('s/call_1')).toBe(false)
    }
  })

  it('are at work again once a message reaches them, and not where it does not', () => {
    const qwen = speaking()
    const message = { task_id: 'general-purpose-call_1', message: 'Once more.' }
    const sends = (id: string, status: string) => {
      qwen.update(changed(id, 'send_message', { status: 'in_progress', rawInput: message }))
      expect(qwen.dialect.activeSubagent!('s/call_1')).toBe(false)
      qwen.update(changed(id, 'send_message', { status }))
    }
    qwen.update(launch)
    qwen.update(over('completed'))
    sends('call_3', 'failed')
    expect(qwen.dialect.activeSubagent!('s/call_1')).toBe(false)
    sends('call_4', 'completed')
    expect(qwen.dialect.activeSubagent!('s/call_1')).toBe(true)
    // Its end names the call that began it, as the first did.
    qwen.update(over('completed'))
    expect(qwen.dialect.activeSubagent!('s/call_1')).toBe(false)
  })

  it('are no longer said to work once Qwen Code reports twice that nothing does, though no end was told', () => {
    const qwen = speaking()
    qwen.update(launch)
    qwen.news()
    const quiet = { sessionId: 's', hasRunningBackgroundTasks: false, holds: [] }
    qwen.works(quiet)
    qwen.works({ ...quiet, hasRunningBackgroundTasks: true })
    qwen.works(quiet)
    expect(qwen.dialect.activeSubagent!('s/call_1')).toBe(true)
    expect(qwen.news()).toEqual([])
    qwen.works(quiet)
    expect(qwen.dialect.activeSubagent!('s/call_1')).toBe(false)
    expect(qwen.news()).toEqual([
      ['s', { sessionUpdate: 'subagent_update', sessionId: 's/call_1', observability: 'envelope', state: { state: 'unknown' } }],
    ])
  })
})

describe('the call that starts a subagent of Qwen Code', () => {
  const read = (fields: Partial<ToolFields>) => readQwenSubagentCall({ toolCallId: 'call_1', name: 'agent', rawInput: INPUT, ...fields })
  const row = {
    kind: 'spawn',
    title: 'Run the tests',
    role: 'general-purpose',
    prompt: 'Run them all.',
    childSessionSuffix: '/call_1',
  }

  it('is read once its model has written it, and says how the subagent ended where the call only says it is done', () => {
    expect(read({ name: 'tool_call', status: 'pending', rawInput: {} })).toEqual({ kind: 'undecided' })
    expect(read({ status: 'pending', rawInput: {} })).toEqual({ kind: 'undecided' })
    expect(read({ status: 'in_progress' })).toEqual({ ...row, status: 'running' })
    const ended = (status: string, answer: string) => read({ status: 'completed', content: said(answer), rawOutput: outcome(status) })
    expect(ended('completed', 'All pass.')).toEqual({ ...row, status: 'done', result: 'All pass.' })
    const limit = 'Subagent did not complete (terminate mode: MAX_TURNS).'
    expect(ended('failed', limit)).toEqual({ ...row, status: 'failed', error: limit })
    expect(ended('cancelled', 'Agent was cancelled by the user.')).toMatchObject({ status: 'cancelled' })
    expect(read({ status: 'failed', content: said('No such agent.') })).toEqual({ ...row, status: 'failed', error: 'No such agent.' })
  })

  it('leaves one in the background running, by the name messages to it use', () => {
    const rawInput = { ...INPUT, run_in_background: true }
    expect(read({ status: 'in_progress', rawInput })).toEqual({ ...row, async: true, status: 'running' })
    const started = read({ status: 'completed', rawInput, content: LAUNCHED, rawOutput: outcome('background', 'background') })
    expect(started).toEqual({ ...row, async: true, status: 'running', childSessionId: 'general-purpose-call_1' })
    // A fork of the session answers at once too, and its end is never told.
    expect(read({ status: 'completed', rawOutput: outcome('running') })).toMatchObject({ async: true, status: 'running' })
  })

  it('is not seen in other calls', () => {
    expect(read({ name: 'run_shell_command', status: 'in_progress', rawInput: { command: 'ls', description: 'List' } })).toBeUndefined()
    // A call its model gave up while writing it.
    expect(read({ name: 'tool_call', status: 'failed', rawInput: {} })).toBeUndefined()
    expect(read({ status: 'failed', rawInput: {} })).toBeUndefined()
  })

  it('reads a message to one, once it is known whether it arrived', () => {
    const sent = (status: string, rawInput: unknown = { task_id: 'general-purpose-call_1', message: 'Once more.' }) =>
      read({ name: 'send_message', status, rawInput })
    expect(sent('in_progress')).toEqual({ kind: 'undecided' })
    expect(sent('completed')).toEqual({
      kind: 'message',
      targetId: 'general-purpose-call_1',
      prompt: 'Once more.',
      settled: true,
      failed: false,
    })
    expect(sent('failed')).toBeUndefined()
    // To a teammate or another of its sessions.
    expect(sent('completed', { to: 'leader', message: 'Done.' })).toBeUndefined()
  })
})

describe('a session whose Qwen Code delegates', () => {
  const OPTIONS = [
    { optionId: 'proceed_always_user', name: 'Always Allow for user', kind: 'allow_always' },
    { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
  ]
  const asks = (toolCallId: string, toolName: string, more: object) => ({
    quiet: true,
    request: {
      method: 'session/request_permission',
      params: {
        sessionId: '$SESSION',
        options: OPTIONS,
        toolCall: { toolCallId, status: 'pending', kind: 'other', ...more, _meta: { toolName } },
      },
    },
  })
  const SHELL = { title: 'Shell: npm test', kind: 'execute', rawInput: { command: 'npm test' } }
  /** A subagent asked for through the wrapper for tools its model has to look up, up to its first command. */
  const delegates = [
    says('I will have them run.'),
    call('call_1', 'tool_call', { title: 'ToolCall' }, { phase: 'preparing' }),
    asks('call_1', 'agent', { title: 'Run the tests', rawInput: INPUT }),
    changed('call_1', 'agent', { status: 'in_progress', title: 'Agent: Run the tests', rawInput: INPUT }),
    says('Running them.', of('call_1')),
    call('call_2', 'run_shell_command', SHELL, of('call_1')),
    asks('call_2', 'run_shell_command', SHELL),
    times('call_2', { subagentId: 'general-purpose-call_1' }),
  ].map(step => ('request' in step ? step : { update: step }))

  async function open(steps: unknown[], answers: Record<string, unknown> = {}) {
    passesFor('qwen', { name: 'qwen-code', version: '0.27.4' })
    const fixture = await fakeAgent(
      {
        FAKE_ACP_CONFIG: 'options',
        FAKE_ACP_MODES: 'plan,default,auto-edit,yolo,auto',
        FAKE_ACP_INITIAL_MODE: 'default',
        FAKE_ACP_ANSWERS: JSON.stringify(answers),
      },
      {},
      { presetId: 'qwen' },
    )
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, `steps ${JSON.stringify(steps)}`)
    /** The next request, allowed. */
    const allow = async (match: object) => {
      const [asked] = (await until(bridge, id, detail => detail.approvals.length === 1)).approvals
      expect(asked).toMatchObject(match)
      await bridge.decide(asked!.id, 'allow')
    }
    return { fixture, bridge, id, allow }
  }

  it('shows each in a row of its own, asks in its name, and keeps its words out of the reply', async () => {
    const { bridge, id, allow } = await open([
      ...delegates,
      { update: changed('call_2', 'run_shell_command', { status: 'completed', content: said('12 passing') }, of('call_1')) },
      { update: says('They all pass.', of('call_1')) },
      { update: changed('call_1', 'agent', { status: 'completed', content: said('They all pass.'), rawOutput: outcome('completed') }) },
      { say: 'The tests pass.' },
    ])
    // Named as the tool it is, not as the wrapper.
    await allow({ toolName: 'agent' })
    expect((await bridge.detail(id)).messages.some(message => message.toolName === 'tool_call')).toBe(false)
    await allow({ toolName: 'run_shell_command', subagent: 'Run the tests' })
    const { messages } = await settled(bridge, id)
    expect(messages.slice(1).map(({ role, toolName, subagent, state }) => [role, subagent?.title ?? toolName, state])).toEqual([
      ['assistant', undefined, 'completed'],
      ['tool', 'agent', 'completed'],
      ['tool', 'Run the tests', 'completed'],
      ['assistant', undefined, 'completed'],
    ])
    expect(messages.find(message => message.subagent)!.subagent).toMatchObject({
      role: 'general-purpose',
      prompt: 'Run them all.',
      status: 'done',
      result: 'They all pass.',
      steps: [
        { role: 'assistant', text: 'Running them.' },
        { toolName: 'run_shell_command', state: 'completed', text: '12 passing' },
        { role: 'assistant', text: 'They all pass.' },
      ],
    })
    expect(messages.at(-1)!.text).toBe('The tests pass.')
  })

  it('settles with a stop the call that was asked about, the subagent and what it was doing', async () => {
    const { bridge, id, allow } = await open([...delegates, { wait: 60_000 }])
    await allow({ toolName: 'agent' })
    await until(bridge, id, detail => detail.approvals.length === 1)
    await bridge.cancel(id)
    const { messages, approvals } = await settled(bridge, id)
    expect(approvals).toEqual([])
    const [asked, row] = messages.filter(message => message.role === 'tool')
    // Neither said how it ended.
    expect([asked!.toolName, asked!.state]).toEqual(['agent', 'failed'])
    expect(row!.subagent).toMatchObject({ status: 'unknown', steps: [{ role: 'assistant' }, { state: 'cancelled' }] })
  })

  it('has a row for a call its model never finished writing, once the turn is over', async () => {
    const preparing = { update: call('call_1', 'tool_call', { title: 'ToolCall' }, { phase: 'preparing' }) }
    const { bridge, id } = await open([preparing, { say: 'No, I will not.' }])
    const { messages } = await settled(bridge, id)
    expect(messages.slice(1).map(({ role, state }) => [role, state])).toEqual([
      ['assistant', 'completed'],
      ['tool', 'cancelled'],
    ])
  })

  it('stops one alone, and the session goes on', async () => {
    const STOP = 'qwen/control/session/task/cancel'
    const ends = changed('call_1', 'agent', { status: 'completed', rawOutput: outcome('cancelled') })
    const answers = { [STOP]: { result: { cancelled: true }, updates: [ends] } }
    const { bridge, id, allow, fixture } = await open([...delegates, { wait: 60_000 }], answers)
    await allow({ toolName: 'agent' })
    await allow({ subagent: 'Run the tests' })
    const row = async () => (await bridge.detail(id)).messages.find(message => message.subagent)!
    await vi.waitFor(async () => expect((await row()).subagent!.stoppable).toBe(true))
    expect(await bridge.cancelSubagent!(id, (await row()).id)).toBe(true)
    await vi.waitFor(async () => expect((await row()).subagent!.status).toBe('cancelled'))
    const { summary, messages } = await bridge.detail(id)
    expect(summary.status).toBe('running')
    expect(messages.slice(1).map(message => message.state)).toEqual(['completed', 'completed', 'cancelled'])
    const sent = (await fixture.log()).filter(entry => entry.event === 'recv').map(entry => entry.method)
    expect(sent).toContain(STOP)
    expect(sent).not.toContain('session/cancel')
  })
})
