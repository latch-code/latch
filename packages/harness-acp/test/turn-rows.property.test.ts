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

/** The script as the agent plays it. A call is reported before it is updated: an update of a call not yet made is one. */
function wire(steps: readonly Step[]): unknown[] {
  const made = new Set<number>()
  return steps.map(item => {
    if (item.kind === 'say') return { say: item.text, ...(item.messageId ? { messageId: item.messageId } : {}) }
    if (item.kind === 'think') return { think: item.text }
    const toolCallId = `call_${item.call}`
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

  it(
    'keep the reply once and in order around every tool call, leave no call open, and read back from disk the same',
    { timeout: 60_000 },
    async () => {
      const agent = await fakeAgent({ FAKE_ACP_CAPS: 'resume' })
      let bridge: Bridge = await agent.open()
      let sessionId: string | undefined
      let turn = 0

      const play = async (steps: Step[]): Promise<void> => {
        const prompt = script(wire(steps))
        if (sessionId === undefined) sessionId = await agent.start(bridge, prompt)
        else await agent.prompt(bridge, sessionId, prompt)
        turn++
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
        expect(tools.map(row => row.id).toSorted()).toEqual(calls.map(id => `tool:${turn}:call_${id}`).toSorted())
        for (const id of calls) {
          const at = rows.findIndex(row => row.id === `tool:${turn}:call_${id}`)
          const first = steps.findIndex(item => (item.kind === 'call' || item.kind === 'update') && item.call === id)
          expect(said(rows.slice(0, at))).toBe(
            steps
              .slice(0, first)
              .map(item => (item.kind === 'say' ? item.text : ''))
              .join(''),
          )
          // The call as its last report left it; one the agent never finished is closed with the turn.
          const reports = steps.filter((item): item is Extract<Step, { kind: 'call' | 'update' }> => 'call' in item && item.call === id)
          const status = reports.findLast(item => item.status !== undefined)?.status
          const row = rows[at]
          if (status === 'completed' || status === 'failed') expect(row.state).toBe(status)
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
