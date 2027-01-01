import { describe, expect, it, vi } from 'vitest'
import type { Message } from '@latch-code/protocol'
import type { Bridge, FileTrackingInput, HarnessHostOptions } from '@latch-code/sdk'
import type { OwnTurn, WireHandlers } from '../src/wires/types.ts'
import { assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

/** The handlers the runtime gave each process, newest last: a test begins a turn on them as a wire would. */
const opened = vi.hoisted(() => [] as WireHandlers[])

vi.mock('../src/wires/index.ts', async original => {
  const module = await original<typeof import('../src/wires/index.ts')>()
  return {
    ...module,
    openWire: (...args: Parameters<typeof module.openWire>) => {
      opened.push(args[2])
      return module.openWire(...args)
    },
  }
})

type Fixture = Awaited<ReturnType<typeof fakeAgent>>

function later<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, failed) => {
    resolve = done
    reject = failed
  })
  return { promise, resolve, reject }
}

const OWN = { ownTurns: true } as const
const openers = (messages: readonly Message[]) => messages.filter(message => message.ownTurn)

/** A session whose first turn a person sent, now settled. */
async function session(host: Partial<HarnessHostOptions> = {}, input: Parameters<Fixture['start']>[2] = OWN) {
  // A preset that reports each turn's own tokens.
  const env = { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'plan,default,auto-edit,yolo,auto', FAKE_ACP_INITIAL_MODE: 'default' }
  const fixture = await fakeAgent(env, {}, { presetId: 'qwen' })
  const bridge = await fixture.open(host)
  const id = await fixture.start(bridge, 'hello', input)
  const detail = await settled(bridge, id)
  const acpSessionId = (await fixture.log()).find(line => line.event === 'recv' && line.method === 'session/prompt')!.params as {
    sessionId: string
  }
  return { fixture, bridge, id, first: detail.summary.runId!, agent: agentOn(acpSessionId.sessionId) }
}

/** The harness's side of a turn it begins on `sessionId`. */
function agentOn(sessionId: string) {
  return {
    sessionId,
    begin(cause: OwnTurn['cause'] = 'timer') {
      const { promise, resolve, reject } = later<unknown>()
      const handlers = opened.at(-1)!
      return {
        taken: handlers.ownTurn!(sessionId, { cause, done: promise }),
        say: (text: string) =>
          handlers.notification('session/update', {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
          }),
        ask: () =>
          handlers.request(
            'session/request_permission',
            {
              sessionId,
              toolCall: { toolCallId: 'own-1', title: 'touch a', kind: 'execute', status: 'pending' },
              options: [
                { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
                { optionId: 'no', name: 'Reject', kind: 'reject_once' },
              ],
            },
            901,
          ),
        end: (result: unknown = { stopReason: 'end_turn' }) => resolve(result),
        fail: reject,
      }
    },
  }
}

const cancels = async (fixture: Fixture) => (await fixture.log()).filter(line => line.method === 'session/cancel').length
const idle = (bridge: Bridge, id: string, runId: string) =>
  until(
    bridge,
    id,
    detail => detail.summary.runId !== runId && detail.summary.status !== 'running' && detail.summary.status !== 'waiting-approval',
  )

describe('a turn the harness begins by itself', () => {
  it('is a turn of the session: a row that opens it, its reply, its times and its changes', async () => {
    const events: unknown[] = []
    const tracked: FileTrackingInput[] = []
    const { bridge, id, first, agent, fixture } = await session({
      securityEvent: event => void events.push(event),
      trackFiles: async input => {
        tracked.push(input)
        return { finish: async () => ({ files: [{ root: 'default', path: 'a.txt', change: 'created' }] }), dispose: () => {} }
      },
    })
    const turn = agent.begin()
    expect(await turn.taken).toBe(true)
    turn.say('The build is green.')
    const running = await bridge.detail(id)
    expect(running.summary.status).toBe('running')
    const [opener] = openers(running.messages)
    expect(opener).toMatchObject({ role: 'system', ownTurn: { cause: 'timer', after: first }, turnId: running.summary.runId })
    expect(running.summary.runId).not.toBe(first)
    await vi.waitFor(() => expect(tracked.map(input => input.runId)).toEqual([first, running.summary.runId]))

    turn.end({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })
    const done = await idle(bridge, id, first)
    expect(done.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
    expect(done.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'The build is green.', state: 'completed' })
    await until(bridge, id, detail => detail.messages.at(-1)?.outputs?.[0]?.path === 'a.txt')
    expect(openers(done.messages)[0]!.turn).toMatchObject({ usage: { inputTokens: 10, outputTokens: 5 } })
    // The person's own turn keeps its record; the reply belongs to the turn after it.
    expect(done.messages.find(message => message.role === 'user')!.turn!.usage).not.toEqual(openers(done.messages)[0]!.turn!.usage)
    expect(events).toContainEqual({ type: 'own-turn', sessionId: id, runId: done.summary.runId, cause: 'timer' })
    expect(await cancels(fixture)).toBe(0)

    // The next one follows this one, and both are still there once the Host starts again.
    const second = agent.begin('background')
    expect(await second.taken).toBe(true)
    second.end()
    await idle(bridge, id, done.summary.runId!)
    await bridge.close()
    const again = await fixture.open()
    const rows = openers((await again.detail(id)).messages)
    expect(rows.map(row => row.ownTurn)).toEqual([
      { cause: 'timer', after: first },
      { cause: 'background', after: done.summary.runId },
    ])
  })

  it('asks nothing before its record is written, and then as any turn does', async () => {
    const written = later<void>()
    const { bridge, id, first, agent } = await session({
      securityEvent: event => (event.type === 'own-turn' ? written.promise : undefined),
    })
    const turn = agent.begin()
    await turn.taken
    const answer = turn.ask()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(bridge.approvals()).toEqual([])
    written.resolve()
    const waiting = await until(bridge, id, detail => detail.summary.status === 'waiting-approval')
    expect(waiting.approvals).toHaveLength(1)
    await bridge.decide(waiting.approvals[0]!.id, 'allow')
    expect(await answer).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } })
    turn.end()
    expect((await idle(bridge, id, first)).summary.runOutcome).toBe('completed')
  })

  it('is stopped when its record cannot be written', async () => {
    const { bridge, id, first, agent, fixture } = await session({
      securityEvent: async event => {
        if (event.type === 'own-turn') throw new Error('disk full')
      },
    })
    const turn = agent.begin()
    await turn.taken
    expect(await turn.ask()).toEqual({ outcome: { outcome: 'cancelled' } })
    await vi.waitFor(async () => expect(await cancels(fixture)).toBe(1))
    turn.end({ stopReason: 'cancelled' })
    const detail = await idle(bridge, id, first)
    expect(detail.summary.runOutcome).toBe('cancelled')
    expect(systemText(detail)).toContain('没能记下 Fake 自己开始的这一轮，已停止它')
    expect(bridge.approvals()).toEqual([])
    // Nothing goes on by itself until the person writes again.
    expect(await agent.begin().taken).toBe(false)
  })

  it('ends with the person’s stop, and none begins after it until the next message', async () => {
    const { bridge, id, first, agent, fixture } = await session()
    const turn = agent.begin()
    await turn.taken
    const stopping = bridge.cancel(id)
    await vi.waitFor(async () => expect(await cancels(fixture)).toBe(1))
    expect((await bridge.detail(id)).summary.status).toBe('running')
    turn.end({ stopReason: 'cancelled' })
    await stopping
    const stopped = await idle(bridge, id, first)
    expect(stopped.summary.runOutcome).toBe('cancelled')
    expect(await agent.begin().taken).toBe(false)

    await fixture.prompt(bridge, id, 'go on', OWN)
    await idle(bridge, id, stopped.summary.runId!)
    const next = agent.begin()
    expect(await next.taken).toBe(true)
    next.end()
    // It did not follow a completed run of its own kind, but the message before it.
    const detail = await until(bridge, id, item => item.summary.status === 'idle' && openers(item.messages).length === 2)
    expect(openers(detail.messages)[1]!.ownTurn!.after).toBe(detail.messages.findLast(message => message.role === 'user')!.turnId)
  })

  it('is not taken where nobody wrote the message before it', async () => {
    const { bridge, id, agent, fixture } = await session({}, {})
    const before = (await bridge.detail(id)).messages
    const turn = agent.begin()
    turn.say('nobody asked for this')
    const asked = turn.ask()
    expect(await turn.taken).toBe(false)
    expect(await asked).toEqual({ outcome: { outcome: 'cancelled' } })
    turn.fail(new Error('stopped by the wire'))
    expect((await bridge.detail(id)).messages).toEqual(before)

    // A person's message allows it, and the next one sent for them takes it back.
    await fixture.prompt(bridge, id, 'mine', OWN)
    await settled(bridge, id)
    await fixture.prompt(bridge, id, 'theirs')
    await settled(bridge, id)
    expect(await agent.begin().taken).toBe(false)
    expect(await agentOn('another-session').begin().taken).toBe(false)
  })

  it('opens after the turn before it is on record, and never beside a message', async () => {
    const { bridge, id, agent, fixture } = await session()
    // Its answer is still on the way when the harness goes on.
    await fixture.prompt(bridge, id, `steps ${JSON.stringify([{ say: 'late' }, { wait: 300 }])}`, OWN)
    await until(bridge, id, detail => detail.liveText === 'late')
    // Two of them, the first over before anyone has taken it: what each says stays its own.
    const quick = agent.begin('background')
    quick.say('one')
    quick.end()
    const turn = agent.begin()
    turn.say('two')
    let taken: boolean | undefined
    void turn.taken.then(value => (taken = value))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(taken).toBeUndefined()
    expect(assistantText(await bridge.detail(id))).not.toContain('one')
    expect(await quick.taken).toBe(true)
    expect(await turn.taken).toBe(true)
    const detail = await until(bridge, id, item => item.liveText === 'two')
    expect(detail.messages.slice(-4).map(message => message.ownTurn?.cause ?? message.text)).toEqual(['late', 'background', 'one', 'timer'])
    // The person's next message waits for it like for any turn.
    await expect(fixture.prompt(bridge, id, 'meanwhile', OWN)).rejects.toMatchObject({ code: 'task-running' })
    turn.fail(new Error('the model is gone'))
    const failed = await until(bridge, id, item => item.summary.status !== 'running')
    expect(failed.summary.runOutcome).toBe('failed')
    expect(assistantText(failed)).not.toContain('the model is gone')

    // The end of the process ends the turn, whatever the wire says of it.
    expect(await agent.begin().taken).toBe(true)
    await bridge.close()
    const detail2 = await (await fixture.open()).detail(id)
    expect(detail2.summary).toMatchObject({ status: 'interrupted', runOutcome: 'interrupted' })
  })
})
