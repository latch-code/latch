import { afterEach, describe, expect, it, vi } from 'vitest'
import { forAll, gen, type Arbitrary } from '@latch-code/testkit'
import { AgentProcess, type ExitInfo } from '../src/wires/process.ts'
import { cut, forgetChildren, lastChild } from './helpers/fake-child.ts'

// The real `AgentProcess` around a child that exists only in memory: what it reads is whatever a test says the agent
// wrote, cut into the chunks the test chooses.
vi.mock('node:child_process', async original => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: (await import('./helpers/fake-child.ts')).fakeSpawn,
}))

afterEach(forgetChildren)

const LIMIT = 2048

type Line =
  | { kind: 'record'; value: Record<string, unknown>; crlf: boolean }
  | { kind: 'blank'; text: string; crlf: boolean }
  | { kind: 'text'; text: string; crlf: boolean }
  | { kind: 'scalar'; json: string; crlf: boolean }
  | { kind: 'bytes'; bytes: number[]; crlf: boolean }
  | { kind: 'full'; crlf: boolean }

type Said = { record: Record<string, unknown> } | { text: string }

const jsonValue: Arbitrary<unknown> = {
  generate(rng, size) {
    const leaf = (): unknown =>
      rng.pick([
        () => gen.adversarialString({ max: 12 }).generate(rng, size),
        () => rng.int(-1000, 1000) / rng.pick([1, 4]),
        () => rng.bool(),
        () => null,
      ])()
    const node = (depth: number): unknown => {
      if (depth === 0 || rng.bool(0.6)) return leaf()
      if (rng.bool()) return Array.from({ length: rng.int(0, 3) }, () => node(depth - 1))
      return Object.fromEntries(Array.from({ length: rng.int(0, 3) }, () => [rng.pick(['a', 'b', '中', '😀', '']), node(depth - 1)]))
    }
    return node(2)
  },
}

const record: Arbitrary<Record<string, unknown>> = gen.map(
  gen.tuple(gen.constantFrom('jsonrpc', 'id', 'method', 'k', '键'), jsonValue, jsonValue),
  ([key, first, second]) => ({ [key]: first, other: second }),
)

const crlf = gen.bool(0.3)
const line: Arbitrary<Line> = gen.freq<Line>(
  [6, gen.map(gen.tuple(record, crlf), ([value, ending]) => ({ kind: 'record', value, crlf: ending }))],
  [2, gen.map(gen.tuple(gen.constantFrom('', ' ', '\t', '  \t '), crlf), ([text, ending]) => ({ kind: 'blank', text, crlf: ending }))],
  [
    2,
    gen.map(gen.tuple(gen.adversarialString({ max: 20 }), crlf), ([text, ending]) => ({
      kind: 'text',
      // A line of its own that is no JSON and never blank.
      text: `x${text.replace(/[\r\n]/gu, ' ')}`,
      crlf: ending,
    })),
  ],
  [
    1,
    gen.map(gen.tuple(gen.constantFrom('[1,2]', '3', '"text"', 'null', 'true', '[]'), crlf), ([json, ending]) => ({
      kind: 'scalar',
      json,
      crlf: ending,
    })),
  ],
  [
    1,
    gen.map(
      gen.tuple(gen.array(gen.constantFrom(0xff, 0xfe, 0xc3, 0x28, 0xe4, 0xb8, 0xf0, 0x9f), { min: 1, max: 6 }), crlf),
      ([bytes, ending]) => ({
        kind: 'bytes',
        bytes,
        crlf: ending,
      }),
    ),
  ],
  [1, gen.map(crlf, ending => ({ kind: 'full', crlf: ending }))],
)

/** A record whose line is exactly as long as a line may be, its carriage return counted. */
function fullRecord(ending: boolean): Record<string, unknown> {
  const empty = Buffer.byteLength(JSON.stringify({ pad: '' }))
  return { pad: 'p'.repeat(LIMIT - empty - (ending ? 1 : 0)) }
}

function body(item: Line): Buffer {
  switch (item.kind) {
    case 'record': {
      const text = Buffer.from(JSON.stringify(item.value))
      // Kept under the limit, whatever was drawn.
      return text.length + 1 > LIMIT ? Buffer.from('{"short":true}') : text
    }
    case 'blank':
      return Buffer.from(item.text)
    case 'text':
      return Buffer.from(item.text)
    case 'scalar':
      return Buffer.from(item.json)
    case 'bytes':
      return Buffer.from(item.bytes)
    case 'full':
    default:
      return Buffer.from(JSON.stringify(fullRecord(item.crlf)))
  }
}

/** What the reader is expected to hand on for the line, worked out from what the line was made of. */
function expected(item: Line): Said[] {
  switch (item.kind) {
    case 'record': {
      const text = JSON.stringify(item.value)
      return [{ record: Buffer.byteLength(text) + 1 > LIMIT ? { short: true } : item.value }]
    }
    case 'blank':
      return []
    case 'text':
      // An unpaired surrogate has no UTF-8 form: it travels as the replacement character.
      return [{ text: Buffer.from(item.text).toString('utf8') }]
    case 'scalar':
      return [{ text: item.json }]
    case 'bytes':
      return [{ text: Buffer.from(item.bytes).toString('utf8') }]
    case 'full':
    default:
      return [{ record: fullRecord(item.crlf) }]
  }
}

/** The stream: every line ended, except the last when `open`, which then ends with the process. */
function stream(lines: readonly Line[], open: boolean): Buffer {
  return Buffer.concat(
    lines.flatMap((item, index) => {
      const last = open && index === lines.length - 1
      return [body(item), Buffer.from(item.crlf ? (last ? '\r' : '\r\n') : last ? '' : '\n')]
    }),
  )
}

function read(chunks: readonly Buffer[], withText: boolean) {
  const said: Said[] = []
  const exits: ExitInfo[] = []
  const agent = AgentProcess.spawn(
    { command: 'no-such-program', args: [], cwd: '/', env: {}, maxLineBytes: LIMIT, redact: text => text },
    {
      record: message => void said.push({ record: message }),
      ...(withText ? { text: (text: string) => void said.push({ text }) } : {}),
      closed: info => void exits.push(info),
    },
  )
  const child = lastChild()
  for (const chunk of chunks) child.say(chunk)
  const beforeExit = said.length
  child.end()
  // Nothing is read from a process that is gone.
  child.say(Buffer.from('{"late":true}\n'))
  return { said, exits, agent, beforeExit }
}

const scenario = gen.record({
  lines: gen.array(line, { max: 12 }),
  open: gen.bool(0.5),
  cuts: gen.array(gen.int(0, 100_000), { max: 40 }),
  bytewise: gen.bool(0.15),
})

describe('property: stdio line framing', () => {
  it('hands on the same lines however the bytes arrive, and a last line without its end once, at exit', () => {
    forAll(
      scenario,
      ({ lines, open, cuts, bytewise }) => {
        const bytes = stream(lines, open)
        const chunks = bytewise
          ? cut(
              bytes,
              Array.from({ length: bytes.length }, (_, index) => index),
            )
          : cut(bytes, cuts)
        expect(Buffer.concat(chunks).equals(bytes)).toBe(true)
        const model = lines.flatMap(expected)
        const whole = read(bytes.length ? [bytes] : [], true)
        const split = read(chunks, true)
        expect(split.said).toEqual(model)
        expect(whole.said).toEqual(model)
        // The line the process never ended is held until the process ends, and is not handed on twice.
        const held = open && lines.length ? expected(lines.at(-1)!).length : 0
        expect(split.beforeExit).toBe(model.length - held)
        expect(whole.beforeExit).toBe(model.length - held)
        for (const run of [whole, split]) {
          expect(run.exits).toHaveLength(1)
          expect(run.exits[0]).toMatchObject({ code: 0, signal: null })
          expect(run.exits[0]?.reason).toBeUndefined()
          expect(run.agent.noise).toBe(0)
        }
        // Without a reader for other lines, each one that was no message is counted, and the count leaves with the exit.
        const counted = read(chunks, false)
        const noise = model.filter(item => 'text' in item).length
        expect(counted.said).toEqual(model.filter(item => 'record' in item))
        expect(counted.agent.noise).toBe(noise)
        expect(counted.exits[0]?.noise).toBe(noise || undefined)
      },
      { runs: 400, seed: 0x1ace_f00d },
    )
  })

  it('ends an agent at the first line past the limit, wherever the chunks fall, keeping what came before', () => {
    forAll(
      gen.record({
        before: gen.array(line, { max: 6 }),
        over: gen.int(1, 64),
        after: gen.array(line, { max: 4 }),
        ended: gen.bool(),
        cuts: gen.array(gen.int(0, 100_000), { max: 24 }),
      }),
      ({ before, over, after, ended, cuts }) => {
        const tooLong = Buffer.from(`${JSON.stringify({ pad: 'p'.repeat(LIMIT + over) })}${ended ? '\n' : ''}`)
        const bytes = Buffer.concat([stream(before, false), tooLong, ended ? stream(after, false) : Buffer.alloc(0)])
        const model = before.flatMap(expected)
        for (const chunks of [[bytes], cut(bytes, cuts)]) {
          const run = read(chunks, true)
          expect(run.said).toEqual(model)
          expect(run.exits).toHaveLength(1)
          expect(run.exits[0]?.reason).toBe('overflow')
        }
      },
      { runs: 200, seed: 0x0f10_0d },
    )
  })
})
