import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bridge } from '@latch-code/sdk'
import type { DriverTaskDetail, Message } from '@latch-code/protocol'
import { BACKGROUND_UPDATE, RpcError } from '../src/protocol.ts'
import type { DialectIo } from '../src/wires/dialect.ts'
import { grokDialect } from '../src/wires/dialects/grok.ts'
import { dialectIo } from './helpers/dialect-io.ts'
import { assistantText, settled, systemText, until } from './helpers/fake-bridge.ts'
import {
  childSays,
  ends,
  fakeGrok,
  finished,
  goal,
  notes,
  over,
  PROMPT,
  runs,
  says,
  scheduled,
  spawned,
  steps,
  tells,
} from './helpers/fake-grok.ts'

const OWN = { ownTurns: true } as const
const SESSION = '$SESSION'
let requests = 0
const rid = () => `grok-goal-${++requests}`

const wake = (n: number | string) => `task-completed-${n}`
/** What the session shows, a word for each row. */
const shown = (detail: DriverTaskDetail, from = 0) =>
  detail.messages.slice(from).map((message: Message) => {
    if (message.ownTurn) return `[${message.ownTurn.cause}]`
    if (message.subagent) return `{${message.subagent.title}: ${message.subagent.status}}`
    return `${message.role === 'user' ? (message.steered ? '+' : '>') : ''}${message.role === 'tool' ? '#' : ''}${message.text.startsWith('steps') ? 'prompt' : message.text}`
  })
const owns = (detail: DriverTaskDetail) => detail.messages.filter(message => message.ownTurn).length
const idleAfter = (bridge: Bridge, id: string, turns: number) =>
  until(bridge, id, detail => owns(detail) === turns && detail.summary.status !== 'running' && detail.summary.status !== 'waiting-approval')

describe('a turn Grok begins by itself', () => {
  it('is a turn of its own with what it says, does and asks, whichever moment it begins in', async () => {
    const { open, start } = await fakeGrok()
    const bridge = await open()
    const ask = {
      request: {
        method: 'session/request_permission',
        params: {
          sessionId: SESSION,
          toolCall: { toolCallId: 'c1', title: 'Execute `ls`', kind: 'execute', rawInput: { command: 'ls' } },
          options: [
            { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'No', kind: 'reject_once' },
          ],
        },
      },
    }
    // The first is announced before the prompt is answered, the second in the same moment as the end of the first.
    const later = [{ say: 'one' }, over(wake(1)), runs(wake(2)), { say: 'two ' }, ask, over(wake(2))]
    const id = await start(bridge, steps(runs(PROMPT(1)), { say: 'ok' }, ...ends(1, runs(wake(1))), { later, after: 20 }), OWN)
    const waiting = await until(bridge, id, detail => detail.approvals.length === 1)
    expect(waiting.summary.status).toBe('waiting-approval')
    await bridge.decide(waiting.approvals[0]!.id, 'allow')
    const detail = await idleAfter(bridge, id, 2)
    expect(shown(detail)).toEqual([
      '>prompt',
      'ok',
      '[background]',
      'one',
      '[background]',
      'two ',
      expect.stringMatching(/^#/),
      expect.stringContaining('allow-once'),
    ])
    expect(detail.summary.runOutcome).toBe('completed')
  })

  it('ends at once when the person stops it, and Grok is told to begin nothing more', async () => {
    const { open, start, prompt, received, exited } = await fakeGrok({}, { cancelGraceMs: 5_000 })
    const bridge = await open()
    const later = [runs(wake(1)), { say: 'on it' }, { wait: 5_000 }]
    // Cancelled, it reports the end of its turn after a moment.
    const ending = [over(wake(1), 'cancelled')]
    const id = await start(
      bridge,
      steps(runs(PROMPT(1)), { say: 'ok' }, ...ends(1), { later, after: 20 }, { later: ending, after: 400 }),
      OWN,
    )
    await until(bridge, id, detail => detail.summary.status === 'running' && owns(detail) === 1)
    await bridge.cancel(id)
    const detail = await bridge.detail(id)
    expect(detail.summary).toMatchObject({ status: 'cancelled', runOutcome: 'cancelled' })
    expect(await exited()).toBe(false)
    expect((await received('session/cancel')).map(entry => entry._meta)).toEqual([{ cancelTrigger: 'client_stop' }])
    await prompt(bridge, id, 'echo next')
    expect(assistantText(await settled(bridge, id))).toContain('next')
  })

  it('is stopped where Latch does not take it, shows and asks nothing, and a message waits for its end', async () => {
    const { open, start, prompt, received, soon, log } = await fakeGrok()
    const bridge = await open()
    const ask = {
      request: {
        method: 'session/request_permission',
        params: {
          sessionId: SESSION,
          toolCall: { toolCallId: 'c', title: 'Execute `ls`', kind: 'execute', _meta: { 'x.ai/requestingSessionId': 'child' } },
          options: [{ optionId: 'allow-once', name: 'Yes', kind: 'allow_once' }],
        },
      },
    }
    // No person's own message came before it. It begins before the turn before it is on record.
    const fired = scheduled('fired', { subagent_id: 'child' })
    const later = [fired, spawned('child', 'loop: look (every 1 minute)'), childSays('child', 'looking'), ask, { wait: 5_000 }]
    const ending = [{ later: [finished('child', false, { status: 'cancelled' })], after: 400 }]
    const id = await start(bridge, steps(runs(PROMPT(1)), { say: 'ok' }, ...ends(1), { later, after: 0 }, ...ending))
    await settled(bridge, id)
    await soon(async () => expect(await received('session/cancel')).toHaveLength(1))
    await soon(async () =>
      expect((await log()).filter(entry => entry.event === 'recv' && entry.result !== undefined).map(entry => entry.result)).toEqual([
        { outcome: { outcome: 'cancelled' } },
      ]),
    )
    expect(shown(await bridge.detail(id))).toEqual(['>prompt', 'ok'])
    await prompt(bridge, id, steps(runs(PROMPT(2)), { say: 'answered' }, ...ends(2)))
    expect(await received('session/prompt')).toHaveLength(1)
    const detail = await settled(bridge, id)
    expect(shown(detail)).toEqual(['>prompt', 'ok', '>prompt', 'answered'])
    expect(await received('session/prompt')).toHaveLength(2)
  })

  it('is nothing to Latch in a session it never opened, which it does not stop either', async () => {
    const { open, start, prompt, received } = await fakeGrok()
    const bridge = await open()
    const strange = JSON.parse(JSON.stringify([runs(wake(1)), over(wake(1))]).replaceAll(SESSION, 'a-stranger')) as unknown[]
    const id = await start(bridge, steps(runs(PROMPT(1)), { say: 'ok' }, ...ends(1), { later: [strange[0]], after: 20 }), OWN)
    await settled(bridge, id)
    await new Promise(resolve => setTimeout(resolve, 100))
    await prompt(bridge, id, steps(runs(PROMPT(2)), strange[1], { say: 'answered' }, ...ends(2)))
    expect(shown(await settled(bridge, id))).toEqual(['>prompt', 'ok', '>prompt', 'answered'])
    expect(await received('session/cancel')).toEqual([])
  })

  it('is over when its process dies', async () => {
    const { open, start, log } = await fakeGrok()
    const bridge = await open()
    const id = await start(
      bridge,
      steps(runs(PROMPT(1)), { say: 'ok' }, ...ends(1), { later: [runs(wake(1)), { say: 'working' }], after: 20 }),
      OWN,
    )
    await until(bridge, id, detail => detail.summary.status === 'running' && owns(detail) === 1)
    process.kill((await log()).at(-1)!.pid, 'SIGKILL')
    const detail = await settled(bridge, id)
    expect(detail.summary).toMatchObject({ status: 'failed', runOutcome: 'interrupted' })
    expect(owns(detail)).toBe(1)
  })

  it('begins no run on a process that dies while the prompt before it still runs', async () => {
    const { open, start, log, soon } = await fakeGrok()
    const bridge = await open()
    const id = await start(bridge, steps(runs(PROMPT(1)), runs(wake(1)), { say: 'on it' }, { wait: 5_000 }), OWN)
    await until(bridge, id, detail => detail.liveText === 'on it')
    process.kill((await log()).at(-1)!.pid, 'SIGKILL')
    await soon(async () => expect((await bridge.detail(id)).summary.status).toBe('failed'))
    await new Promise(resolve => setTimeout(resolve, 100))
    const detail = await bridge.detail(id)
    expect(detail.summary.status).toBe('failed')
    expect(owns(detail)).toBe(0)
  })

  it('does not take what a command of an earlier turn printed for a call of its own', async () => {
    const { open, start } = await fakeGrok()
    const bridge = await open()
    const call = (toolCallId: string) => ({
      update: { sessionUpdate: 'tool_call', toolCallId, title: 'Execute `build`', kind: 'execute', status: 'completed' },
    })
    const left = (tool_call_id: string) => ({
      notify: {
        method: '_x.ai/task_backgrounded',
        params: { sessionId: SESSION, update: { sessionUpdate: 'task_backgrounded', tool_call_id, task_id: tool_call_id } },
      },
    })
    const printed = (toolCallId: string, text: string) => ({
      update: { sessionUpdate: 'tool_call_update', toolCallId, content: [{ type: 'content', content: { type: 'text', text } }] },
    })
    const later = [printed('a', 'built'), runs(wake('a')), { say: 'one' }, printed('b', 'late'), printed('b', 'later'), over(wake('a'))]
    const id = await start(
      bridge,
      steps(runs(PROMPT(1)), call('a'), left('a'), call('b'), left('b'), { say: 'ok' }, ...ends(1), { later, after: 30 }),
      OWN,
    )
    const detail = await idleAfter(bridge, id, 1)
    const rows = shown(detail)
    expect(rows.slice(rows.indexOf('[background]'))).toEqual(['[background]', 'one'])
    expect(rows[1]).toContain('built')
  })
})

describe('adding to a run of Grok', () => {
  it('that comes too late for a turn is answered in the same run, once', async () => {
    const { open, start, received } = await fakeGrok()
    const bridge = await open()
    const later = [
      runs(wake(1)),
      says(wake(1), 'one'),
      { await: '_x.ai/interject' },
      over(wake(1)),
      runs('interject-fallback-1'),
      { wait: 30 },
      says('interject-fallback-1', 'two'),
      over('interject-fallback-1'),
    ]
    const id = await start(bridge, steps(runs(PROMPT(1)), { say: 'ok' }, ...ends(1), { later, after: 20 }), OWN)
    await until(bridge, id, detail => detail.liveText === 'one')
    expect(await bridge.steer!(id, 'this too', rid())).toBe('injected')
    const detail = await idleAfter(bridge, id, 1)
    expect(shown(detail).map(row => row.replace(/\{.*interjectionId.*\}/u, ''))).toEqual([
      '>prompt',
      'ok',
      '[background]',
      'one',
      '+this too',
      'two',
    ])
    expect(await received('_x.ai/interject', 'session/prompt')).toHaveLength(2)
  })
})

describe('a timer of Grok', () => {
  it('keeps the process, and what it starts is one run with its subagent and the turn that reads its result', async () => {
    const { open, start, exited, prompt, soon } = await fakeGrok({}, { idleMs: 40 })
    const bridge = await open()
    // All of it comes before Latch has taken the run.
    const later = [
      scheduled('fired', { subagent_id: 'child', next_fire_at: '2026-12-31T00:00:00Z' }),
      spawned('child', 'loop: look (every 1 minute)'),
      childSays('child', 'looking'),
      finished('child', true),
      runs('subagent-completed-child'),
      { say: 'nothing new' },
      over('subagent-completed-child'),
    ]
    const id = await start(bridge, steps(runs(PROMPT(1)), scheduled('created'), { say: 'set' }, ...ends(1), { later, after: 400 }), OWN)
    const detail = await idleAfter(bridge, id, 1)
    expect(await exited()).toBe(false)
    expect(shown(detail)).toEqual(['>prompt', 'set', '[timer]', '{loop: look (every 1 minute): done}', 'nothing new'])
    const { subagent } = detail.messages.find(message => message.subagent)!
    expect(subagent).toMatchObject({ result: 'found' })
    expect(subagent!.steps.map(step => step.text)).toEqual(['looking'])
    await prompt(bridge, id, steps(runs(PROMPT(2)), scheduled('deleted', { reason: 'cancelled' }), { say: 'gone' }, ...ends(2)))
    await settled(bridge, id)
    await soon(async () => expect(await exited()).toBe(true))
  })
})

describe('a subagent that goes on after the turn', () => {
  it('still asks, as itself, and is allowed only by the person', async () => {
    const { open, start, log } = await fakeGrok()
    const bridge = await open()
    const input = { variant: 'Task', prompt: 'look', description: 'the scout', subagent_type: 'general-purpose', run_in_background: true }
    const call = (more: Record<string, unknown>) => ({ update: { toolCallId: 'spawn', ...more } })
    const named = { _meta: { 'x.ai/tool': { name: 'spawn_subagent' } } }
    const asks = (requesting: string, toolCallId: string) => ({
      request: {
        method: 'session/request_permission',
        params: {
          sessionId: SESSION,
          toolCall: {
            toolCallId,
            title: 'Execute `curl`',
            kind: 'execute',
            rawInput: { command: 'curl' },
            _meta: { 'x.ai/requestingSessionId': requesting },
          },
          options: [
            { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'No', kind: 'reject_once' },
          ],
        },
      },
    })
    const id = await start(
      bridge,
      steps(
        runs(PROMPT(1)),
        call({ sessionUpdate: 'tool_call', title: 'spawn_subagent', rawInput: input, ...named }),
        spawned('scout', 'the scout'),
        call({ sessionUpdate: 'tool_call_update', status: 'completed' }),
        // Its own call names its own session, and is no subagent's.
        asks(SESSION, 'own'),
        ...ends(1),
        { later: [asks('scout', 'theirs')], after: 60 },
      ),
      OWN,
    )
    const first = await until(bridge, id, detail => detail.approvals.length === 1)
    expect(first.approvals[0]!.subagent).toBeUndefined()
    await bridge.decide(first.approvals[0]!.id, 'reject')
    const second = await until(bridge, id, detail => detail.approvals[0]?.subagent !== undefined)
    expect(second.approvals[0]!.subagent).toBe('the scout')
    expect(shown(second).filter(row => row.startsWith('{the scout'))).toEqual(['{the scout: running}'])
    await bridge.decide(second.approvals[0]!.id, 'reject')
    await vi.waitFor(async () =>
      expect((await log()).filter(entry => entry.event === 'recv' && entry.result !== undefined).map(entry => entry.result)).toEqual([
        { outcome: { outcome: 'selected', optionId: 'reject-once' } },
        { outcome: { outcome: 'selected', optionId: 'reject-once' } },
      ]),
    )
    // It opens no turn, however often it asks.
    const detail = await bridge.detail(id)
    expect([owns(detail), systemText(detail)]).toEqual([0, ''])
  })
})

describe('a goal of Grok', () => {
  it('is one run whatever turns it takes, with the tokens of all of them', async () => {
    const { open, start } = await fakeGrok()
    const bridge = await open()
    const id = await start(
      bridge,
      steps(
        runs(PROMPT(1), 'words'),
        goal('active'),
        says(PROMPT(1), 'fir'),
        says(PROMPT(1), 'st'),
        says(PROMPT(1), 'next', 2),
        ...ends(1, runs('goal-summary-1')),
        {
          later: [
            says('goal-summary-1', 'second'),
            over('goal-summary-1'),
            // In between a command of its own ended, while the goal is still active.
            { wait: 40 },
            runs(wake(1)),
            says(wake(1), 'third'),
            notes(wake(1), 'Goal complete.'),
            over(wake(1)),
            goal('complete'),
          ],
          after: 20,
        },
      ),
      OWN,
    )
    const detail = await settled(bridge, id)
    expect(shown(detail)).toEqual(['>prompt', 'first', 'next', 'second', 'third', 'Goal complete.'])
    expect(detail.goal).toEqual({ objective: 'ship it', status: 'complete', commands: { clear: '/goal clear' } })
    // The fake's own answer has no usage; the turns that followed had 10 and 5 each.
    expect(detail.summary.usage).toMatchObject({ inputTokens: 20, outputTokens: 10 })
  })

  it('is paused and cleared by its commands while it runs, and the run ends with the goal’s rest', async () => {
    const { open, start, received } = await fakeGrok({
      FAKE_ACP_COMMANDS: JSON.stringify([{ name: 'goal', description: 'x' }]),
      FAKE_ACP_COMMAND_STEPS: JSON.stringify({ goal: [{ wait: 60 }] }),
    })
    const bridge = await open()
    const id = await start(
      bridge,
      steps(
        runs(PROMPT(1), '/goal ship it'),
        goal('active'),
        says(PROMPT(1), 'working'),
        { wait: 120 },
        runs(PROMPT(1), '/goal ship it', [PROMPT(2)]),
        ...ends(1, runs(PROMPT(2), '/goal pause')),
        { later: [goal('user_paused'), notes(PROMPT(2), 'Goal paused.'), runs(), over(PROMPT(2))], after: 20 },
      ),
      OWN,
    )
    const working = await until(bridge, id, detail => detail.goal?.status === 'active' && detail.liveText === 'working')
    expect(working.goal!.commands).toEqual({ pause: '/goal pause', clear: '/goal clear' })
    expect(await bridge.steer!(id, '/goal pause', rid())).toBe('injected')
    const detail = await settled(bridge, id)
    expect(shown(detail)).toEqual(['>prompt', 'working', '+/goal pause', 'Goal paused.'])
    expect(detail.goal).toMatchObject({ status: 'paused', commands: { resume: '/goal resume', clear: '/goal clear' } })
    expect((await received('session/prompt')).map(entry => entry.prompt)).toEqual([
      [{ type: 'text', text: expect.stringContaining('steps') }],
      [{ type: 'text', text: '/goal pause' }],
    ])
    expect(await received('_x.ai/interject')).toEqual([])
  })
})

describe('what the turns of a session are to Latch', () => {
  /** As Grok answers a prompt, with more in it than is added up. */
  const USAGE = {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    modelCalls: 3,
    modelUsage: { m: { inputTokens: 100 } },
    numTurns: 3,
  }
  type Call = [name: string, ...rest: unknown[]]
  type Said = { notify: { method: string; params: unknown } }
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  /** The dialect with a Grok whose every message the test says itself. `takes`: whether Latch shows a turn Grok began. */
  function grok({
    takes = true,
    request = async () => ({ result: { status: 'queued' } }) as unknown,
  }: { takes?: boolean; request?: DialectIo['request'] } = {}) {
    const calls: Call[] = []
    const work: unknown[] = []
    const dialect = grokDialect(
      dialectIo({
        request,
        notify: (method, params) => void calls.push(['notify', method, params]),
        report: (method, params, ofTurn) =>
          void (method === BACKGROUND_UPDATE
            ? work.push((params as { work: unknown }).work)
            : calls.push(['report', (params as { update: { sessionUpdate: string } }).update.sessionUpdate, ofTurn])),
        beginTurn: async (sessionId, cause) => {
          calls.push(['begin', sessionId, cause])
          if (!takes) dialect.cancel!({ sessionId })
          return takes
        },
        endTurn: (sessionId, result) =>
          void calls.push(['end', sessionId, result instanceof Error ? result : (result as { stopReason: string }).stopReason]),
      }),
    )
    dialect.support({ _meta: { agentVersion: '1.0.100' } })
    /** One or more of the helper's messages, in the session `s` unless another is named. */
    const tell = (said: Said | Said[], session = 's') =>
      [said]
        .flat()
        .map(({ notify }) => dialect.observe!(notify.method, JSON.parse(JSON.stringify(notify.params).replaceAll(SESSION, session))))
    const prompt = (session = 's') => {
      const { _meta } = dialect.prompt!({ sessionId: session, prompt: [] }) as { _meta: { promptId: string } }
      tell(runs(_meta.promptId), session)
      return _meta.promptId
    }
    /** Grok ends the prompt's turn and answers it. */
    const answer = (id: string, stopReason = 'end_turn', session = 's') => {
      const rest = dialect.goesOn!(session, { stopReason, _meta: { promptId: id, usage: USAGE } })
      if (!rest) dialect.ended!(session)
      return rest
    }
    const steer = (text: string, session = 's') =>
      dialect.steer!({ sessionId: session, prompt: [{ type: 'text', text }], timeoutMs: 1_000 })
    return { work, dialect, calls, tell, prompt, answer, steer, tick: (ms: number) => vi.advanceTimersByTimeAsync(ms) }
  }

  it('names each prompt, and keeps what the request already says', () => {
    const { dialect } = grok()
    const sent = dialect.prompt!({ sessionId: 's', prompt: [], _meta: { kept: 1 } })
    expect(sent).toEqual({ sessionId: 's', prompt: [], _meta: { kept: 1, promptId: expect.stringMatching(/^latch-/) } })
  })

  it('says why Grok began one', async () => {
    for (const [id, cause] of [
      [wake(1), 'background'],
      ['subagent-completed-1', 'background'],
      ['workflow-completed-1', 'background'],
      ['notifications-1', 'background'],
      ['scheduler-fired-1', 'timer'],
      ['goal-summary-1', 'goal'],
      ['goal-classifier-nudge-1', 'goal'],
      ['interject-fallback-1', 'other'],
      ['something-new', 'other'],
    ] as const) {
      const { calls, tell } = grok()
      tell([runs(id), over(id)])
      expect(calls, id).toEqual([
        ['begin', 's', cause],
        ['end', 's', 'end_turn'],
      ])
    }
  })

  it('opens a run for each of several, and the end of one never ends another', async () => {
    const { calls, tell } = grok()
    tell([runs(wake(1)), over('another'), runs(), runs(wake(2)), over(wake(1)), over(wake(2))])
    expect(calls).toEqual([
      ['begin', 's', 'background'],
      // The end of the first came after the second had begun.
      ['end', 's', 'end_turn'],
      ['begin', 's', 'background'],
      ['end', 's', 'end_turn'],
    ])
  })

  it('keeps two sessions and the sessions of subagents apart', async () => {
    const { calls, tell, prompt, answer } = grok()
    const first = prompt('a')
    tell([runs(wake(1))], 'b')
    tell([spawned('child', 'x')], 'a')
    tell([runs('own-of-child'), over('own-of-child')], 'child')
    tell([runs(), over(first)], 'a')
    expect(answer(first, 'end_turn', 'a')).toBeUndefined()
    tell([over(wake(1))], 'b')
    expect(calls).toEqual([
      ['begin', 'b', 'background'],
      ['end', 'b', 'end_turn'],
    ])
  })

  it('still follows a session after what was said of a thousand others', () => {
    const { calls, tell, prompt } = grok()
    prompt()
    for (let n = 0; n < 1_100; n++) tell(tells({ sessionUpdate: 'background_tasks', tasks: [] }), `gone-${n}`)
    expect(calls).toEqual([])
    tell(over('unknown'))
    tell(scheduled('created'))
    prompt('new')
    tell(runs(wake(1)), 'other')
    expect(calls).toEqual([['begin', 'other', 'background']])
  })

  it('waits for the goal’s next turn only while the goal is active, and not for long', async () => {
    const { calls, tell, tick } = grok()
    tell([goal('active'), runs('goal-summary-1'), over('goal-summary-1')])
    await tick(1_000)
    tell([runs('goal-summary-2'), over('goal-summary-2')])
    expect(calls).toEqual([['begin', 's', 'goal']])
    tell(goal('no_progress_paused'))
    expect(calls.at(-1)).toEqual(['end', 's', 'end_turn'])
    tell([goal('active'), runs('goal-summary-3'), over('goal-summary-3')])
    await tick(2_000)
    expect(calls.slice(2)).toEqual([
      ['begin', 's', 'goal'],
      ['end', 's', 'end_turn'],
    ])
  })

  it('ends a goal’s run at once with a stop or an error, though the goal is said to rest only afterwards', async () => {
    const { calls, tell } = grok()
    tell([goal('active'), runs('goal-summary-1'), over('goal-summary-1', 'cancelled')])
    tell([goal('active'), runs('goal-summary-2'), over('goal-summary-2', 'error', { agent_result: 'no such model' })])
    expect(calls).toEqual([
      ['begin', 's', 'goal'],
      ['end', 's', 'cancelled'],
      ['begin', 's', 'goal'],
      ['end', 's', new RpcError(-32603, 'no such model')],
    ])
  })

  it('ends a prompt’s run with what its goal’s last turn ended with', async () => {
    const { tell, prompt, answer, calls } = grok()
    const id = prompt()
    tell([goal('active'), runs(), over(id), runs('goal-summary-1')])
    const rest = answer(id)!
    tell([over('goal-summary-1', 'error', { error: { code: -32000, message: 'Sign in', data: 'x' } })])
    await expect(rest).rejects.toMatchObject({ code: -32000, message: 'Sign in', data: 'x' })
    expect(calls).toEqual([])
  })

  it('shows what follows a prompt that ended with an error', () => {
    const { tell, prompt, dialect, calls } = grok()
    const id = prompt()
    tell([runs(), over(id, 'error'), runs(wake(1))])
    expect(calls).toEqual([])
    dialect.ended!('s')
    expect(calls).toEqual([['begin', 's', 'background']])
  })

  it('stops the prompt that runs once the turn before it was stopped', () => {
    const { tell, dialect, calls } = grok()
    const { _meta } = dialect.prompt!({ sessionId: 's', prompt: [] }) as { _meta: { promptId: string } }
    tell(runs(wake(1), 'x', [_meta.promptId]))
    expect(dialect.cancel!({ sessionId: 's' })).toEqual({ sessionId: 's', _meta: { cancelTrigger: 'client_stop' } })
    tell([over(wake(1), 'cancelled')])
    expect(calls).toEqual([])
    tell(runs(_meta.promptId))
    expect(calls).toEqual([['notify', 'session/cancel', { sessionId: 's', _meta: { cancelTrigger: 'client_stop' } }]])
  })

  it('ends a run that is stopped between two of its turns, though Grok has nothing to report', async () => {
    const { tell, dialect, calls, tick } = grok()
    tell([goal('active'), runs('goal-summary-1'), over('goal-summary-1')])
    dialect.cancel!({ sessionId: 's' })
    await tick(500)
    expect(calls.at(-1)).toEqual(['end', 's', 'cancelled'])
  })

  it('takes a turn for over that Grok no longer runs, and leaves one that Latch did not take to the wire', async () => {
    const shownOne = grok()
    shownOne.tell([runs(wake(1)), runs()])
    expect(await shownOne.steer('x')).toBe('promptRequired')
    await shownOne.tick(2_000)
    expect(shownOne.calls.at(-1)).toEqual(['end', 's', 'end_turn'])
    const refused = grok({ takes: false })
    refused.tell(runs(wake(1)))
    await refused.tick(60_000)
    // It is not offered again, and says nothing any more that would keep the process.
    expect(refused.calls).toEqual([['begin', 's', 'background']])
    expect(refused.dialect.working).toBe(false)
    // Its end is that of the prompt before which the wire gave it up.
    refused.prompt()
    expect(refused.calls.slice(1)).toEqual([['end', 's', 'cancelled']])
  })

  it('takes off only the mark of the session’s own calls, and answers no request itself', () => {
    const { dialect } = grok()
    const marked = (requesting: unknown) => ({
      sessionId: 's',
      toolCall: { toolCallId: 'c', _meta: { kept: 1, 'x.ai/requestingSessionId': requesting } },
    })
    for (const [requesting, left] of [
      ['s', { kept: 1 }],
      ['child', { kept: 1, 'x.ai/requestingSessionId': 'child' }],
      ['', { kept: 1, 'x.ai/requestingSessionId': '' }],
    ] as const) {
      const params = marked(requesting)
      expect(dialect.answer!('session/request_permission', params)).toBeUndefined()
      expect(params.toolCall._meta).toEqual(left)
    }
  })

  it('hands over what subagents do as their run’s until it is known whether Latch shows it', async () => {
    const fired = [scheduled('fired', { subagent_id: 'child' }), spawned('child', 'loop'), childSays('child', 'looking')]
    const early: Call[] = [
      ['begin', 's', 'timer'],
      ['report', 'subagent_spawned', true],
      ['report', 'agent_message_chunk', true],
    ]
    const taken = grok()
    expect(taken.tell(fired)).toEqual([false, true, true])
    expect(taken.calls).toEqual(early)
    await taken.tick(0)
    expect(taken.tell([childSays('child', 'more'), finished('child', false)])).toEqual([false, false])
    expect(taken.calls.slice(3)).toEqual([['end', 's', 'end_turn']])
    const refused = grok({ takes: false })
    refused.tell(fired)
    await refused.tick(0)
    // One that it starts itself is of that run too, and stays so once the run is over.
    expect(refused.tell(spawned('nested', 'deeper'), 'child')).toEqual([true])
    expect(refused.tell([finished('child', false, { status: 'cancelled' }), childSays('nested', 'still here')])).toEqual([true, true])
    expect(refused.calls).toEqual([...early, ['end', 's', 'cancelled']])
  })

  it('still says of a subagent of an earlier turn what it does during a run that Latch does not show', async () => {
    const { tell, prompt, answer, tick } = grok({ takes: false })
    const id = prompt()
    tell(spawned('early', 'a long look'))
    tell([runs(), over(id)])
    answer(id)
    tell(runs(wake(1)))
    await tick(0)
    expect(tell([childSays('early', 'found it'), finished('early', false), spawned('late', 'another')])).toEqual([false, false, true])
  })

  it('does not wait for a timer’s work after a prompt, and opens a run for what is left of it', () => {
    const { tell, prompt, answer, calls } = grok()
    const id = prompt()
    tell([scheduled('fired', { subagent_id: 'child' }), spawned('child', 'loop'), runs(), over(id)])
    expect(answer(id)).toBeUndefined()
    expect(calls).toEqual([['begin', 's', 'timer']])
  })

  it('may begin more only for a session Latch prompted and nobody stopped', () => {
    const { tell, dialect, prompt } = grok()
    tell(scheduled('created'))
    // A session it only opened again has its timers too, and a turn there is not Latch's.
    expect(dialect.working).toBe(false)
    prompt()
    expect(dialect.working).toBe(true)
    tell(scheduled('fired', { next_fire_at: null }))
    expect(dialect.working).toBe(false)
    const tasks = (...status: string[]) => tells({ sessionUpdate: 'background_tasks', tasks: status.map(item => ({ status: item })) })
    tell(tasks('completed', 'running'))
    expect(dialect.working).toBe(true)
    dialect.cancel!({ sessionId: 's' })
    expect(dialect.working).toBe(false)
    prompt()
    tell(tasks('completed'))
    expect(dialect.working).toBe(false)
    tell(spawned('child', 'x'))
    expect([dialect.working, dialect.activeSubagent!('child')]).toEqual([true, true])
    tell(finished('child', false))
    expect([dialect.working, dialect.activeSubagent!('child')]).toEqual([false, false])
  })

  it('lists its commands and timers in the background, and stops each by the method Grok has for it', async () => {
    const asked: unknown[] = []
    const outcomes: unknown[] = [{ outcome: 'killed' }, { deleted: true }, { outcome: 'not_found' }]
    const { tell, dialect, work } = grok({
      request: async (method, params) => {
        asked.push([method, params])
        return { result: outcomes.shift() }
      },
    })
    const task = {
      task_id: 't',
      command: 'npm run dev',
      description: 'serve',
      kind: 'bash',
      started_at: '2027-01-01T05:57:58.810651+00:00',
    }
    tell(tells({ sessionUpdate: 'task_backgrounded', tool_call_id: 'call', task_id: 't' }))
    tell(
      tells({
        sessionUpdate: 'background_tasks',
        tasks: [{ ...task, status: 'running' }, { status: 'running' }, { ...task, status: 'failed' }],
      }),
    )
    tell(tells({ sessionUpdate: 'scheduled_task_created', task_id: 'timer', prompt: 'look again' }))
    expect(work.at(-1)).toEqual([
      { id: 't', kind: 'command', label: 'npm run dev', since: '2027-01-01T05:57:58.810Z', toolCallId: 'call', stoppable: true },
      { id: 'unnamed-1', kind: 'task', label: '' },
      { id: 'timer', kind: 'timer', label: 'look again', stoppable: true },
    ])
    await dialect.stopWork!('s', 't')
    await dialect.stopWork!('s', 'timer')
    await expect(dialect.stopWork!('s', 't')).rejects.toThrow()
    expect(asked).toEqual([
      ['_x.ai/task/kill', { sessionId: 's', taskId: 't' }],
      ['_x.ai/scheduler/delete', { sessionId: 's', taskId: 'timer' }],
      ['_x.ai/task/kill', { sessionId: 's', taskId: 't' }],
    ])
    tell(tells({ sessionUpdate: 'background_tasks', tasks: [] }))
    tell(tells({ sessionUpdate: 'scheduled_task_deleted', task_id: 'timer' }))
    expect(work.at(-1)).toEqual([])
  })

  it('waits for an addition whose answer is on its way as the turn ends, and never says it has to be sent again', async () => {
    let taken!: (answer: unknown) => void
    const { tell, prompt, answer, steer, tick, calls } = grok({ request: () => new Promise(resolve => (taken = resolve)) })
    const id = prompt()
    const added = steer('this too')
    tell([runs(), over(id)])
    const rest = answer(id)!
    taken({ result: { status: 'queued' } })
    expect(await added).toBe('injected')
    tell([runs('interject-fallback-1'), over('interject-fallback-1')])
    expect(await rest).toMatchObject({ stopReason: 'end_turn', _meta: { promptId: id, usage: { inputTokens: 110, outputTokens: 55 } } })
    await tick(5_000)
    expect(calls).toEqual([])
  })

  it('sends only a command of the goal that runs into its turn, and knows when Grok did not get it', async () => {
    const asked: unknown[] = []
    let fail!: (error: Error) => void
    const { tell, prompt, steer, tick } = grok({
      request: (method, params) => {
        asked.push([method, params])
        return new Promise((_, reject) => (fail = reject))
      },
    })
    prompt()
    // No goal is active: it waits for a turn of its own, as every other command does.
    for (const text of ['/goal pause', '/compact']) expect(await steer(text)).toBe('promptRequired')
    tell(goal('active'))
    expect(await steer('/compact')).toBe('promptRequired')
    expect(asked).toEqual([])
    const refused = steer('/goal pause')
    expect(asked).toEqual([
      ['session/prompt', { sessionId: 's', prompt: [{ type: 'text', text: '/goal pause' }], _meta: { promptId: expect.any(String) } }],
    ])
    fail(new RpcError(-32603, 'no'))
    expect(await refused).toBe('failed')
    const silent = steer('/goal clear')
    await tick(1_000)
    expect(await silent).toBe('unknown')
  })

  it('sends one between two rounds of the goal too, and keeps the run open for it', async () => {
    const asked: Array<{ _meta: { promptId: string } }> = []
    let done!: (answer: unknown) => void
    const { tell, steer, tick, calls } = grok({
      request: (_method, params) => {
        asked.push(params as (typeof asked)[number])
        return new Promise(resolve => (done = resolve))
      },
    })
    tell([goal('active'), runs('goal-summary-1'), over('goal-summary-1')])
    await tick(1_900)
    expect(await steer('and this')).toBe('promptRequired')
    const paused = steer('/goal pause')
    await tick(900)
    tell(runs(asked[0]!._meta.promptId, '/goal pause'))
    expect(await paused).toBe('injected')
    tell([goal('user_paused'), over(asked[0]!._meta.promptId)])
    expect(calls).toEqual([['begin', 's', 'goal']])
    done({ stopReason: 'end_turn' })
    await tick(0)
    expect(calls.slice(1)).toEqual([['end', 's', 'end_turn']])
  })

  it('takes additions in the turn that works for a goal, not in one that only answers a command', async () => {
    for (const [text, outcome] of [
      ['/goal ship it', 'injected'],
      ['/goal resume', 'injected'],
      ['/goal pause', 'promptRequired'],
      ['/goal', 'promptRequired'],
      ['/compact', 'promptRequired'],
    ] as const) {
      const { tell, steer } = grok()
      tell(runs('p', text))
      expect(await steer('and this'), text).toBe(outcome)
    }
  })
})
