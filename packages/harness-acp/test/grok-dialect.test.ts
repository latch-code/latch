import { describe, expect, it } from 'vitest'
import { RpcError } from '../src/protocol.ts'
import type { DialectIo } from '../src/wires/dialect.ts'
import { grokDialect } from '../src/wires/dialects/grok.ts'
import { ForkRefused } from '../src/wires/types.ts'
import { dialectIo } from './helpers/dialect-io.ts'
import { assistantText, settled, until } from './helpers/fake-bridge.ts'
import { fakeGrok, PROMPT, runs, steps } from './helpers/fake-grok.ts'

/** The dialect in front of a Grok that answers this. */
const speaking = (request: DialectIo['request']) => {
  const dialect = grokDialect(dialectIo({ request }))
  dialect.support({ _meta: { agentVersion: '1.0.100' } })
  return dialect
}
let requests = 0
const rid = () => `grok-dialect-${++requests}`

describe('adding to a turn of Grok', () => {
  it('goes in while a turn of its model runs, and splits the turn there', async () => {
    const fixture = await fakeGrok()
    const bridge = await fixture.open()
    const id = await fixture.start(
      bridge,
      steps(runs(PROMPT(1), 'fix it'), { say: 'working' }, { await: '_x.ai/interject' }, { say: ' and done' }),
    )
    await until(bridge, id, detail => detail.liveText?.includes('working') === true || assistantText(detail).includes('working'))
    expect(await bridge.steer!(id, 'and the tests', rid())).toBe('injected')
    const detail = await settled(bridge, id)
    expect(
      detail.messages.filter(message => message.role === 'user').map(message => [message.steered, message.steered && message.text]),
    ).toEqual([
      [undefined, undefined],
      [true, 'and the tests'],
    ])
    expect(await fixture.received('_x.ai/interject')).toEqual([
      { method: '_x.ai/interject', sessionId: expect.any(String), text: 'and the tests', interjectionId: expect.any(String) },
    ])
  })

  it('waits for a turn of its own where nothing would take it in: one of its commands runs, or the turn is over there', async () => {
    const fixture = await fakeGrok()
    const bridge = await fixture.open()
    for (const state of [[runs(PROMPT(1), '/compact keep the plan')], [runs(PROMPT(2)), runs()]]) {
      const id = await fixture.start(bridge, steps(...state, { say: 'working' }, { wait: 400 }))
      await until(bridge, id, detail => detail.liveText?.includes('working') === true || assistantText(detail).includes('working'))
      expect(await bridge.steer!(id, 'also this', rid())).toBe('prompt-required')
      await settled(bridge, id)
    }
    expect(await fixture.received('_x.ai/interject')).toEqual([])
  })

  it('sends a picture along, and leaves what an addition cannot carry for a turn', async () => {
    const asked: unknown[] = []
    const dialect = speaking(async (_method, params) => (asked.push(params), { result: { status: 'queued' } }))
    const { _meta } = dialect.prompt!({ sessionId: 's' }) as { _meta: { promptId: string } }
    dialect.observe!('_x.ai/queue/changed', { sessionId: 's', runningPromptId: _meta.promptId, runningText: '/tmp/a.png is wrong' })
    const image = { type: 'image', mimeType: 'image/png', data: 'AAAA' }
    const text = { type: 'text', text: 'see this' }
    expect(await dialect.steer!({ sessionId: 's', prompt: [text, image], timeoutMs: 10 })).toBe('injected')
    expect(asked).toEqual([{ sessionId: 's', text: 'see this', interjectionId: expect.any(String), content: [text, image] }])
    const file = { type: 'resource', resource: { uri: 'latch-attachment:1', text: 'x' } }
    expect(await dialect.steer!({ sessionId: 's', prompt: [text, file], timeoutMs: 10 })).toBe('promptRequired')
    // Added to a turn, a command is only words to its model.
    expect(await dialect.steer!({ sessionId: 's', prompt: [{ type: 'text', text: '/goal pause' }], timeoutMs: 10 })).toBe('promptRequired')
    dialect.ended!('s')
    expect(await dialect.steer!({ sessionId: 's', prompt: [text], timeoutMs: 10 })).toBe('promptRequired')
    expect(asked).toHaveLength(1)
  })

  it('does not say an unreadable answer took it', async () => {
    const dialect = speaking(async () => ({ ok: true }))
    dialect.observe!('_x.ai/queue/changed', { sessionId: 's', runningPromptId: 'p' })
    expect(await dialect.steer!({ sessionId: 's', prompt: [{ type: 'text', text: 'x' }], timeoutMs: 10 })).toBe('unknown')
  })

  it('is offered from the version it was checked on', () => {
    const support = (agentVersion?: string) => speaking(async () => undefined).support({ _meta: { agentVersion } })
    expect(support('1.0.100')).toEqual({ steer: true, steerAttachments: true, fork: true, rename: true })
    expect(support('1.0.101')).toHaveProperty('steer')
    for (const version of ['1.0.99', 'nightly', undefined]) expect(support(version)).toEqual({})
  })
})

describe('naming a Grok session', () => {
  it('passes the person’s name on', async () => {
    const fixture = await fakeGrok()
    let name: string | undefined
    const bridge = await fixture.open({ personTitle: () => name })
    const id = await fixture.start(bridge, 'echo one')
    await settled(bridge, id)
    name = 'The parser'
    await bridge.titleChanged!(id)
    expect(await fixture.received('_x.ai/session/rename')).toEqual([
      { method: '_x.ai/session/rename', sessionId: expect.any(String), title: 'The parser' },
    ])
  })
})

/** One line of a session's record: a prompt by its index, one of Grok's own commands, an addition, or an update of its own. */
type Said = { at: number } & ({ prompt: number } | { own: true } | { update: string })

describe('forking a Grok session', () => {
  const START = Date.parse('2026-12-01T00:00:00.000Z')
  const iso = (seconds: number) => new Date(START + seconds * 1000).toISOString()

  /** Grok's side of a fork, over a record as `_x.ai/session/updates` gives it. */
  function grok(record: Said[], answers: Record<string, unknown> = {}) {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const opens = (said: Said) => !('update' in said)
    const dialect = speaking(async (method, asked) => {
      const params = asked as Record<string, unknown>
      calls.push({ method, params })
      if (method in answers) return answers[method]
      if (method === '_x.ai/session/fork') return { newSessionId: 'forked', chatMessagesCopied: 2 }
      if (method === 'session/resume') return { configOptions: [{ id: 'model' }] }
      if (method !== '_x.ai/session/updates') throw new RpcError(-32601, method)
      const { offset, limit } = params as { offset: number; limit: number }
      return {
        updates: record.slice(offset, offset + limit).map(said => ({
          method: 'session/update',
          params: {
            sessionId: 'source',
            update: {
              sessionUpdate: 'update' in said ? said.update : 'user_message_chunk',
              ...('prompt' in said ? { _meta: { promptIndex: said.prompt } } : 'own' in said ? { _meta: { hostTurn: true } } : {}),
            },
            _meta: { agentTimestampMs: START + said.at * 1000 },
          },
        })),
        totalCount: record.length,
        promptStarts: record.flatMap((said, index) => (opens(said) ? [index] : [])),
      }
    })
    const fork = (at: { before: number; whole?: true }) =>
      dialect.fork!({ sessionId: 'source', cwd: '/work', mcpServers: [], ...at, before: iso(at.before) }, 5_000)
    const kept = () => calls.find(call => call.method === '_x.ai/session/fork')?.params.targetPromptIndex
    return { calls, fork, kept }
  }
  const TURNS: Said[] = [0, 1, 2, 3].flatMap(turn => [
    { at: turn * 10 + 1, prompt: turn },
    { at: turn * 10 + 5, update: 'agent_message_chunk' },
  ])

  it('keeps the turns up to the point, and opens the copy so that it can be prompted', async () => {
    for (const [before, last] of [
      [10, 0],
      [20, 1],
      [30, 2],
    ] as const) {
      const { fork, kept, calls } = grok(TURNS)
      expect(await fork({ before })).toEqual({ configOptions: [{ id: 'model' }], sessionId: 'forked' })
      expect(kept(), String(before)).toBe(last)
      expect(calls.slice(-2)).toEqual([
        {
          method: '_x.ai/session/fork',
          params: { sourceSessionId: 'source', sourceCwd: '/work', newCwd: '/work', targetPromptIndex: last },
        },
        { method: 'session/resume', params: { sessionId: 'forked', cwd: '/work', mcpServers: [] } },
      ])
    }
  })

  it('takes the whole session without reading its record', async () => {
    const { fork, calls } = grok(TURNS)
    await fork({ before: 100, whole: true })
    expect(calls.map(call => call.method)).toEqual(['_x.ai/session/fork', 'session/resume'])
    expect(calls[0]!.params).not.toHaveProperty('targetPromptIndex')
  })

  it('does not keep a command or an addition that came after the point', async () => {
    const record: Said[] = [
      { at: 1, prompt: 0 },
      { at: 5, own: true },
      { at: 11, own: true },
      { at: 21, prompt: 1 },
    ]
    for (const before of [4, 10]) {
      const { fork, kept } = grok(record)
      await expect(fork({ before })).rejects.toThrow(ForkRefused)
      expect(kept()).toBeUndefined()
    }
    // What came before the point stays with its turn.
    const { fork, kept } = grok(record)
    await fork({ before: 20 })
    expect(kept()).toBe(0)
  })

  it('leaves the fork to the text record where a later compaction has rewritten what the model gets', async () => {
    const compacted: Said[] = [...TURNS.slice(0, 6), { at: 27, update: 'auto_compact_completed' }, { at: 28, own: true }, ...TURNS.slice(6)]
    await expect(grok(compacted).fork({ before: 20 })).rejects.toThrow(ForkRefused)
    // Asked right after a compaction, its record may hold only the first of the two lines that say so.
    const late: Said[] = [...TURNS, { at: 37, update: 'compaction_checkpoint' }]
    await expect(grok(late).fork({ before: 20 })).rejects.toThrow(ForkRefused)
    // The turn that was forked after ended with the compaction: its summary belongs to it.
    const after = grok(compacted)
    await after.fork({ before: 30 })
    expect(after.kept()).toBe(2)
  })

  it('does not guess from a record it cannot read, or one that begins later', async () => {
    for (const answers of [{ '_x.ai/session/updates': { updates: 'x' } }, { '_x.ai/session/fork': {} }])
      await expect(grok(TURNS, answers).fork({ before: 20 })).rejects.toThrow(ForkRefused)
    const later = grok(TURNS)
    await expect(later.fork({ before: 0 })).rejects.toThrow(ForkRefused)
    expect(later.kept()).toBeUndefined()
  })
})
