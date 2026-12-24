import { describe, expect, it } from 'vitest'
import { deepFreeze } from '@latch-code/core/node-kit'
import { forAll, gen, type Arbitrary } from '@latch-code/testkit'
import { RowBytesBySession, sessionJson, type RowBytes } from '../src/row-json.ts'

const text = (pieces: readonly Uint8Array[]) => Buffer.concat(pieces).toString('utf8')

/** What the store wrote before rows were remembered: the text serialized whole, then encoded. */
function whole(task: object, head: string, tail: string): Buffer {
  return Buffer.from(`${head}${JSON.stringify(task)}${tail}`, 'utf8')
}

function expectSame(task: object, rows: RowBytes, head = '{"task":', tail = '}'): ReturnType<typeof sessionJson> {
  const json = sessionJson(task, rows, head, tail)
  const expected = whole(task, head, tail)
  if (!Buffer.concat(json.pieces).equals(expected)) expect(text(json.pieces)).toBe(expected.toString('utf8'))
  return json
}

const key = gen.adversarialString({ min: 1, max: 6 })
const scalar: Arbitrary<unknown> = gen.freq<unknown>(
  [6, gen.adversarialString({ max: 24 })],
  [2, gen.int(-1000, 1000)],
  [1, gen.constantFrom<unknown>(null, undefined, true, false, 0.5, -0, Number.NaN, Number.POSITIVE_INFINITY, 1e21, '')],
)

/** Plain data as a row holds it, undefined members and array holes of `undefined` included. */
function plain(depth: number): Arbitrary<unknown> {
  if (depth === 0) return scalar
  const inner = plain(depth - 1)
  return gen.freq<unknown>(
    [3, scalar],
    [2, gen.array(inner, { max: 4 })],
    [3, gen.map(gen.array(gen.tuple(key, inner), { max: 5 }), entries => Object.fromEntries(entries))],
  )
}

/** A row and how it is held: frozen throughout, frozen at the top only, or still being edited. */
const row = gen.record({
  id: gen.string({ min: 1, max: 8 }),
  body: plain(3),
  held: gen.constantFrom('frozen', 'frozen', 'frozen', 'shallow', 'draft', 'scalar'),
})
type RowSpec = typeof row extends Arbitrary<infer T> ? T : never

interface Built {
  id: string
  role: string
  nested: { body: unknown }
  text: string
}

function isBuilt(value: unknown): value is Built {
  return typeof value === 'object' && value !== null && 'nested' in value
}

function made(spec: RowSpec): unknown {
  if (spec.held === 'scalar') return spec.body
  const built: Built = { id: spec.id, role: 'tool', nested: { body: structuredClone(spec.body) }, text: spec.id }
  if (spec.held === 'frozen') return deepFreeze(built)
  return spec.held === 'shallow' ? Object.freeze(built) : built
}

const edit = gen.record({
  kind: gen.constantFrom('replace', 'append', 'remove', 'insert', 'swap', 'inPlace', 'freeze', 'none'),
  at: gen.int(0, 40),
  other: gen.int(0, 40),
  row,
})

/** A task's members beside its rows. */
function others(entries: Array<[string, unknown]>): Record<string, unknown> {
  return Object.fromEntries(entries.filter(([name]) => name !== 'messages' && name !== 'toJSON'))
}

const session = gen.record({
  rows: gen.array(row, { max: 12 }),
  edits: gen.array(edit, { max: 16 }),
  /** Where `messages` stands among the task's other members. */
  before: gen.array(gen.tuple(key, plain(2)), { max: 3 }),
  after: gen.array(gen.tuple(key, plain(2)), { max: 3 }),
  tail: gen.constantFrom('}', ',"receipts":{"prompt":{"taskId":"会话","payloadHash":"p"}}}'),
})

describe('a session serialized with its rows remembered', () => {
  it('gives the bytes of the text serialized whole, through any edits of its rows', () => {
    forAll(
      session,
      ({ rows: specs, edits, before, after, tail }) => {
        const messages = specs.map(made)
        const task = { ...others(before), messages, ...others(after) }
        const rows: RowBytes = new WeakMap()
        expectSame(task, rows, '{"task":', tail)
        for (const { kind, at, other, row: spec } of edits) {
          const index = messages.length ? at % messages.length : 0
          if (kind === 'replace' && messages.length) messages[index] = made(spec)
          else if (kind === 'append') messages.push(made(spec))
          else if (kind === 'remove') messages.splice(index, 1)
          else if (kind === 'insert') messages.splice(index, 0, made(spec))
          else if (kind === 'swap' && messages.length) {
            const second = other % messages.length
            ;[messages[index], messages[second]] = [messages[second], messages[index]]
          } else if (kind === 'inPlace') {
            // Whatever is not frozen may change where it is: a draft itself, or what a row frozen at the top holds.
            const target = messages[index]
            if (isBuilt(target) && !Object.isFrozen(target)) target.text += '+'
            if (isBuilt(target) && !Object.isFrozen(target.nested)) target.nested.body = spec.body
          } else if (kind === 'freeze' && messages.length) deepFreeze(messages[index])
          expectSame(task, rows, '{"task":', tail)
        }
      },
      { runs: 300 },
    )
  })

  it('serializes a frozen row once, and a row that can still change every time', () => {
    const frozen = deepFreeze({ id: 'a', role: 'assistant', text: '旧😀'.repeat(200) })
    const draft = { id: 'b', role: 'tool', text: 'running', tool: { output: 'x'.repeat(300) } }
    // Frozen itself, but what it holds is not: its object does not stand for its content.
    const shallow = Object.freeze({ id: 'c', role: 'tool', tool: { output: 'first' } })
    // Frozen, yet a date changes under it.
    const dated = Object.freeze({ id: 'd', at: Object.freeze(new Date(0)) })
    const task = { summary: { id: 's' }, messages: [frozen, draft, shallow, dated], revision: 1 }
    const rows: RowBytes = new WeakMap()
    const chars = () => `{"task":${JSON.stringify(task)}}`.length
    const first = expectSame(task, rows)
    expect(first.remembered).toBe(Buffer.byteLength(JSON.stringify(frozen)))
    expect(first.chars).toBe(chars())

    draft.text = 'done'
    shallow.tool.output = 'second'
    dated.at.setTime(86_400_000)
    const second = expectSame(task, rows)
    expect(text(second.pieces)).toContain('"output":"second"')
    expect(text(second.pieces)).toContain('1970-01-02')
    expect(second.remembered).toBe(first.remembered)
    expect(second.chars).toBe(chars() - JSON.stringify(frozen).length)
    expect(second.pieces).toContain(first.pieces.find(piece => piece.length === first.remembered))
  })

  it('serializes whole what is not a plain task: no rows to take, or its own toJSON', () => {
    const rows: RowBytes = new WeakMap()
    const frozen = deepFreeze({ id: 'a', text: 'kept' })
    expectSame({ summary: { id: 's' }, revision: 1 }, rows)
    expectSame({ messages: 'none' }, rows)
    expectSame({ messages: [frozen], toJSON: () => ({ replaced: true }) }, rows)
    expectSame({ messages: Object.assign([frozen], { toJSON: () => 'rows' }) }, rows)
    expectSame({ messages: [frozen, { toJSON: () => undefined }, () => 1, Symbol('s'), undefined] }, rows)
    // An array with a hole holds null there.
    const sparse: unknown[] = [frozen]
    sparse[2] = frozen
    expect(text(expectSame({ messages: sparse }, rows).pieces)).toBe(
      '{"task":{"messages":[{"id":"a","text":"kept"},null,{"id":"a","text":"kept"}]}}',
    )
    expect(() => sessionJson({ messages: [], count: 1n }, rows, '', '')).toThrow(TypeError)
    const cycle: { id: string; self?: unknown } = { id: 'loop' }
    cycle.self = cycle
    expect(() => sessionJson({ messages: [Object.freeze(cycle)] }, rows, '', '')).toThrow(TypeError)
  })
})

describe('the sessions whose rows are remembered', () => {
  it('forgets the least recently written sessions past the limit, never the one just written', () => {
    const sessions = new RowBytesBySession(100)
    expect(sessions.rows('one', false)).toBeUndefined()
    const one = sessions.rows('one', true)!
    sessions.weigh('one', 60)
    const two = sessions.rows('two', true)!
    sessions.weigh('two', 30)
    expect([...sessions.sessions()]).toEqual(['one', 'two'])
    // Written again, `one` is the most recent, and it grew: `two` goes.
    expect(sessions.rows('one', false)).toBe(one)
    sessions.weigh('one', 80)
    expect([...sessions.sessions()]).toEqual(['one'])
    expect(sessions.rows('two', false)).toBeUndefined()
    // A session larger than the limit keeps its own rows while it is the one being written.
    const three = sessions.rows('three', true)!
    sessions.weigh('three', 500)
    expect([...sessions.sessions()]).toEqual(['three'])
    expect(sessions.rows('three', false)).toBe(three)
    expect(sessions.rows('two', true)).not.toBe(two)
    sessions.weigh('two', 10)
    expect([...sessions.sessions()]).toEqual(['two'])
    sessions.forget('two')
    sessions.rows('four', true)
    sessions.weigh('four', 100)
    sessions.rows('five', true)
    sessions.weigh('five', 0)
    expect([...sessions.sessions()]).toEqual(['four', 'five'])
  })
})
