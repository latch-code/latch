import { describe, expect, it } from 'vitest'
import type { DriverTaskDetail, Message } from '@latch-code/protocol'
import type { Bridge } from '@latch-code/sdk'
import { gen, type Arbitrary } from '@latch-code/testkit'
import { fakeAgent, settled } from './helpers/fake-bridge.ts'
import { forAllAsync } from './helpers/property-async.ts'

// One turn of the fake agent as a test scripts it or draws it at random (its `script` turn), through the real driver: what
// the session then holds, and what it holds again once it is read back from disk.

type Step =
  | { kind: 'say'; text: string; messageId?: string }
  | { kind: 'think'; text: string }
  | { kind: 'call'; call: number; status: 'pending' | 'in_progress'; title: string }
  | { kind: 'update'; call: number; status?: 'in_progress' | 'completed' | 'failed'; title?: string; output?: string }

const words = gen.adversarialString({ min: 1, max: 12, units: ['a', 'b', 'Z', ' ', '\n', '中', '文', '😀', '.', '-', '`', '*', '#', '1'] })
const call = gen.int(0, 2)

const step: Arbitrary<Step> = gen.freq<Step>(
  [
    6,
    gen.map(gen.tuple(words, gen.constantFrom(undefined, undefined, 'm1', 'm2')), ([text, messageId]) => ({
      kind: 'say',
      text,
      ...(messageId ? { messageId } : {}),
    })),
  ],
  [2, gen.map(words, text => ({ kind: 'think', text }))],
  [
    3,
    gen.map(gen.tuple(call, gen.constantFrom<'pending' | 'in_progress'>('pending', 'in_progress'), words), ([id, status, title]) => ({
      kind: 'call',
      call: id,
      status,
      title: `t${title}`,
    })),
  ],
  [
    4,
    gen.map(
      gen.tuple(
        call,
        gen.constantFrom<'in_progress' | 'completed' | 'failed' | undefined>('in_progress', 'completed', 'failed', undefined),
        gen.bool(0.3),
        gen.bool(0.5),
        words,
      ),
      ([id, status, retitle, withOutput, text]) => ({
        kind: 'update',
        call: id,
        ...(status ? { status } : {}),
        ...(retitle ? { title: `r${text}` } : {}),
        ...(withOutput ? { output: `o${text}` } : {}),
      }),
    ),
  ],
)

/**
 * A call's ID in a turn. An agent may use an ID again in a later turn, and here every other turn does. Not the very
 * next one: an update that names a call the turn before left unfinished is that call's late report, which has cases of
 * its own below.
 */
const callId = (turn: number, call: number) => `call_${turn % 2 ? 'a' : 'b'}${call}`

/** The script as the agent plays it. A call is reported before it is updated: an update of a call not yet made is one. */
function wire(steps: readonly Step[], turn: number): unknown[] {
  const made = new Set<number>()
  return steps.map(item => {
    if (item.kind === 'say') return { say: item.text, ...(item.messageId ? { messageId: item.messageId } : {}) }
    if (item.kind === 'think') return { think: item.text }
    const toolCallId = callId(turn, item.call)
    if (item.kind === 'call' && !made.has(item.call)) {
      made.add(item.call)
      return { tool: { toolCallId, title: item.title, kind: 'read', status: item.status } }
    }
    made.add(item.call)
    return {
      update: {
        toolCallId,
        ...(item.status ? { status: item.status } : {}),
        ...('title' in item && item.title ? { title: item.title } : {}),
        ...('output' in item && item.output ? { content: [{ type: 'content', content: { type: 'text', text: item.output } }] } : {}),
      },
    }
  })
}

/** The prompt that has the fake agent play those steps as one turn. */
const script = (steps: readonly unknown[]) => `script ${Buffer.from(JSON.stringify(steps)).toString('base64url')}`

const said = (rows: readonly Message[]) =>
  rows
    .filter(row => row.role === 'assistant')
    .map(row => row.text)
    .join('')

describe('property: the rows a turn leaves', () => {
  it('puts a call first reported by an update after the reply said before it', async () => {
    const agent = await fakeAgent()
    const bridge = await agent.open()
    // No `tool_call` came first: the update is the first the client hears of the call.
    const steps = [{ say: 'before ' }, { update: { toolCallId: 'call_1', title: 'Read a.txt', status: 'completed' } }, { say: 'after' }]
    const sessionId = await agent.start(bridge, script(steps))
    const detail = await settled(bridge, sessionId)
    expect(detail.summary.status).toBe('idle')
    expect(detail.messages.slice(1).map(row => (row.role === 'tool' ? row.id : row.text))).toEqual(['before ', 'tool:1:call_1', 'after'])
  })

  /** The rows after the last message a person sent: a tool's by its ID, a subagent's as `subagent`, a reply's by its text. */
  const shape = (detail: DriverTaskDetail) =>
    detail.messages
      .slice(detail.messages.findLastIndex(row => row.role === 'user') + 1)
      .map(row => (row.subagent ? 'subagent' : row.role === 'tool' ? row.id : row.text))
  const output = (text: string) => [{ type: 'content', content: { type: 'text', text } }]

  it('sends a late report of a call the turn before left unfinished to that call’s own row, and leaves this turn’s reply whole', async () => {
    const agent = await fakeAgent()
    const bridge = await agent.open()
    // The turn ends while the job runs: Latch closes its row, the result unknown.
    const sessionId = await agent.start(
      bridge,
      script([{ tool: { toolCallId: 'job_9', title: 'Long job', kind: 'execute', status: 'in_progress' } }, { say: 'started' }]),
    )
    const first = await settled(bridge, sessionId)
    expect(first.messages.find(row => row.id === 'tool:1:job_9')).toMatchObject({ state: 'failed' })
    // The job's end arrives in the middle of the next turn's sentence.
    await agent.prompt(
      bridge,
      sessionId,
      script([
        { say: 'The answer ' },
        { update: { toolCallId: 'job_9', status: 'completed', content: output('job done') } },
        { say: 'is 42' },
      ]),
    )
    const second = await settled(bridge, sessionId)
    expect(shape(second)).toEqual(['The answer is 42'])
    expect(second.messages.filter(row => row.role === 'tool').map(row => [row.id, row.state])).toEqual([['tool:1:job_9', 'completed']])
    expect(second.messages.find(row => row.id === 'tool:1:job_9')?.tool?.output).toBe('job done')
    // Settled now: the same ID in an update from here on is another call, first heard of then, with a row of its turn.
    await agent.prompt(
      bridge,
      sessionId,
      script([{ say: 'again ' }, { update: { toolCallId: 'job_9', status: 'completed' } }, { say: 'done' }]),
    )
    expect(shape(await settled(bridge, sessionId))).toEqual(['again ', 'tool:3:job_9', 'done'])
  })

  it('takes a tool_call that names a call the turn before left unfinished as a call of this turn', async () => {
    const agent = await fakeAgent()
    const bridge = await agent.open()
    const open = { toolCallId: 'call_1', title: 'Job', kind: 'execute', status: 'in_progress' }
    const sessionId = await agent.start(bridge, script([{ tool: open }]))
    await settled(bridge, sessionId)
    await agent.prompt(
      bridge,
      sessionId,
      script([{ say: 'next ' }, { tool: open }, { update: { toolCallId: 'call_1', status: 'completed' } }, { say: 'done' }]),
    )
    const detail = await settled(bridge, sessionId)
    expect(shape(detail)).toEqual(['next ', 'tool:2:call_1', 'done'])
    // The earlier call stays as its turn left it.
    expect(detail.messages.filter(row => row.role === 'tool').map(row => [row.id, row.state])).toEqual([
      ['tool:1:call_1', 'failed'],
      ['tool:2:call_1', 'completed'],
    ])
  })

  it('strips untrusted actions and exitCode from a late tool_call_update on an ACP wire', async () => {
    const agent = await fakeAgent()
    const bridge = await agent.open()
    const open = { toolCallId: 'call_1', title: 'Run cmd', kind: 'execute', status: 'in_progress' }
    const sessionId = await agent.start(bridge, script([{ tool: open }]))
    await settled(bridge, sessionId)
    await agent.prompt(
      bridge,
      sessionId,
      script([
        { say: 'before ' },
        {
          update: {
            toolCallId: 'call_1',
            status: 'completed',
            exitCode: 0,
            actions: [{ kind: 'read', path: 'secret.txt' }],
            content: output('finished late'),
          },
        },
        { say: 'after' },
      ]),
    )
    const detail = await settled(bridge, sessionId)
    expect(shape(detail)).toEqual(['before after'])
    const row = detail.messages.find(item => item.id === 'tool:1:call_1')!
    expect(row).toMatchObject({ state: 'completed', tool: { output: 'finished late' } })
    expect(row.tool?.actions).toBeUndefined()
    expect(row.tool?.exitCode).toBeUndefined()
  })

  it('does not end the reply for an update that makes no row: a subagent’s call first heard of in this turn, folded into its row', async () => {
    const env = { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'plan,default,auto-edit,auto,yolo', FAKE_ACP_INITIAL_MODE: 'default' }
    const agent = await fakeAgent(env, {}, { presetId: 'qwen' })
    const bridge = await agent.open()
    // A subagent begun by the session's own call, which is shown as the subagent and has no row of its own. It works on
    // in the background when the turn ends.
    const task = {
      toolCallId: 'call_t',
      name: 'agent',
      title: 'Agent: helper',
      kind: 'other',
      rawInput: { description: 'helper', prompt: 'look around', run_in_background: true },
    }
    const sessionId = await agent.start(
      bridge,
      script([{ say: 'starting ' }, { tool: { ...task, status: 'in_progress' } }, { say: 'it runs' }]),
    )
    const first = await settled(bridge, sessionId)
    expect(shape(first)).toEqual(['starting ', 'subagent', 'it runs'])
    // Its end is reported in the next turn, in the middle of a sentence: this turn has not heard of the call, and the
    // report goes to the subagent's row, which is there already.
    await agent.prompt(
      bridge,
      sessionId,
      script([{ say: 'one ' }, { update: { ...task, status: 'failed', content: output('gave up') } }, { say: 'two' }]),
    )
    const second = await settled(bridge, sessionId)
    expect(shape(second)).toEqual(['one two'])
    const rows = second.messages.filter(row => row.subagent)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.subagent).toMatchObject({ status: 'failed' })
  })

  it(
    'keep the reply once and in order around every tool call, leave no call open, and read back from disk the same',
    { timeout: 60_000 },
    async () => {
      const agent = await fakeAgent({ FAKE_ACP_CAPS: 'resume' })
      let bridge: Bridge = await agent.open()
      let sessionId: string | undefined
      let turn = 0

      const play = async (steps: Step[]): Promise<void> => {
        turn++
        const prompt = script(wire(steps, turn))
        if (sessionId === undefined) sessionId = await agent.start(bridge, prompt)
        else await agent.prompt(bridge, sessionId, prompt)
        const detail: DriverTaskDetail = await settled(bridge, sessionId)
        expect(detail.summary.status).toBe('idle')
        const from = detail.messages.findLastIndex(row => row.role === 'user')
        expect(detail.messages[from]?.text).toBe(prompt)
        const rows = detail.messages.slice(from + 1)

        // The reply: every piece once, in the order it was said, whatever rows it is spread over.
        expect(said(rows)).toBe(steps.map(item => (item.kind === 'say' ? item.text : '')).join(''))
        // The thinking likewise, on the rows of the reply it came with.
        expect(rows.map(row => row.reasoning ?? '').join('')).toBe(steps.map(item => (item.kind === 'think' ? item.text : '')).join(''))

        // One row for each call, after everything said before the call was first reported and before anything said later.
        const calls = [...new Set(steps.flatMap(item => (item.kind === 'call' || item.kind === 'update' ? [item.call] : [])))]
        const tools = rows.filter(row => row.role === 'tool')
        expect(tools.map(row => row.id).toSorted()).toEqual(calls.map(id => `tool:${turn}:${callId(turn, id)}`).toSorted())
        for (const id of calls) {
          const at = rows.findIndex(row => row.id === `tool:${turn}:${callId(turn, id)}`)
          const first = steps.findIndex(item => (item.kind === 'call' || item.kind === 'update') && item.call === id)
          expect(said(rows.slice(0, at))).toBe(
            steps
              .slice(0, first)
              .map(item => (item.kind === 'say' ? item.text : ''))
              .join(''),
          )
          // The call as its last report left it; one the agent never finished is closed with the turn. Progress that comes
          // after the call's end is late: it neither opens the call again nor changes it.
          let status: Extract<Step, { kind: 'call' | 'update' }>['status']
          const ended = () => status === 'completed' || status === 'failed'
          const reports = steps.filter((item): item is Extract<Step, { kind: 'call' | 'update' }> => {
            if (!('call' in item) || item.call !== id) return false
            if (ended() && (item.status === 'pending' || item.status === 'in_progress')) return false
            status = item.status ?? status
            return true
          })
          const row = rows[at]
          if (ended()) expect(row.state).toBe(status)
          else expect(['failed', 'cancelled']).toContain(row.state)
          const title = reports.findLast(item => 'title' in item && item.title)?.title
          if (title) expect(row.tool?.title).toBe(title)
        }
        // Nothing of the turn is left running, queued or waiting.
        for (const row of rows) expect(['running', 'queued', 'awaiting-approval', 'streaming']).not.toContain(row.state)

        // A Host that starts again reads the same session.
        await bridge.close()
        bridge = await agent.open()
        expect((await bridge.detail(sessionId)).messages).toEqual(detail.messages)
      }

      await forAllAsync(gen.array(step, { max: 14 }), play, { runs: 24, seed: 0x5e9_0001, maxShrinks: 40 })
    },
  )
})
