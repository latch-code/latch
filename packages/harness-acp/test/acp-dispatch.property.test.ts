import { afterEach, describe, expect, it, vi } from 'vitest'
import { gen, type Arbitrary } from '@latch-code/testkit'
import { RPC, RpcError } from '../src/protocol.ts'
import { AcpWire } from '../src/wires/acp.ts'
import { ConnectionClosed, isRecord, type ExitInfo } from '../src/wires/process.ts'
import { forgetChildren, lastChild } from './helpers/fake-child.ts'
import { forAllAsync } from './helpers/property-async.ts'

// The real `AcpWire` and `AgentProcess` around a child that exists only in memory.
vi.mock('node:child_process', async original => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: (await import('./helpers/fake-child.ts')).fakeSpawn,
}))

afterEach(forgetChildren)

/** Which request of the Host a reply names. */
type Target =
  | { to: 'pending' | 'answered' | 'withdrawn' | 'unknown' | 'text'; pick: number }
  | { to: 'bad'; id: 'true' | 'object' | 'array' | 'null' | 'absent' }

type Shape =
  | { kind: 'result'; value: unknown }
  | { kind: 'error'; code: 'number' | 'text' | 'absent'; message: 'text' | 'number' | 'absent' | 'long'; data: boolean }
  | { kind: 'bare' }
  | { kind: 'error-text' }
  | { kind: 'result-null-error'; value: unknown }
  | { kind: 'result-text-error'; value: unknown }
  | { kind: 'both'; value: unknown }

type Behaviour = 'value' | 'void' | 'null' | 'rpc' | 'rpc-data' | 'error' | 'throw' | 'hang'

type Op =
  | { op: 'request'; onResult: 'none' | 'record' | 'throw'; signal: 'none' | 'live' | 'aborted' }
  | { op: 'abort'; pick: number }
  | { op: 'reply'; target: Target; shape: Shape; versioned: boolean; glue: boolean }
  | { op: 'notify'; method: 'session/update' | 'boom'; id: 'absent' | 'null'; glue: boolean }
  | {
      op: 'ask'
      id: 'number' | 'text' | 'empty' | 'pending' | 'true' | 'object' | 'array'
      pick: number
      behaviour: Behaviour
      glue: boolean
    }
  | { op: 'junk'; line: string; glue: boolean }
  | { op: 'exit' }

type Outcome =
  | { status: 'resolved'; value: unknown }
  | { status: 'rejected'; error: 'rpc'; code: number; message: string; data: unknown }
  | { status: 'rejected'; error: 'closed' }
  | { status: 'rejected'; error: string }

const value = gen.constantFrom<unknown>({ ok: true }, null, 0, '', [1, 2], { nested: { text: '中😀' } }, false)
const pick = gen.int(0, 7)
const glue = gen.bool(0.25)

const target: Arbitrary<Target> = gen.freq<Target>(
  [8, gen.map(pick, n => ({ to: 'pending', pick: n }))],
  [2, gen.map(pick, n => ({ to: 'answered', pick: n }))],
  [1, gen.map(pick, n => ({ to: 'withdrawn', pick: n }))],
  [1, gen.map(pick, n => ({ to: 'unknown', pick: n }))],
  [1, gen.map(pick, n => ({ to: 'text', pick: n }))],
  [
    2,
    gen.map(gen.constantFrom<'true' | 'object' | 'array' | 'null' | 'absent'>('true', 'object', 'array', 'null', 'absent'), id => ({
      to: 'bad',
      id,
    })),
  ],
)

const shape: Arbitrary<Shape> = gen.freq<Shape>(
  [6, gen.map(value, result => ({ kind: 'result', value: result }))],
  [
    3,
    gen.map(
      gen.tuple(
        gen.constantFrom<'number' | 'text' | 'absent'>('number', 'text', 'absent'),
        gen.constantFrom<'text' | 'number' | 'absent' | 'long'>('text', 'number', 'absent', 'long'),
        gen.bool(),
      ),
      ([code, message, data]) => ({ kind: 'error', code, message, data }),
    ),
  ],
  [1, gen.constant({ kind: 'bare' })],
  [1, gen.constant({ kind: 'error-text' })],
  [1, gen.map(value, result => ({ kind: 'result-null-error', value: result }))],
  [1, gen.map(value, result => ({ kind: 'result-text-error', value: result }))],
  [1, gen.map(value, result => ({ kind: 'both', value: result }))],
)

const JUNK = [
  '[]',
  '[{"id":0,"result":1}]',
  '7',
  '"text"',
  'null',
  'true',
  'not json at all',
  '{"id":0,"result":',
  '{}',
  '{"jsonrpc":"2.0"}',
]

const op: Arbitrary<Op> = gen.freq<Op>(
  [
    8,
    gen.map(
      gen.tuple(
        gen.constantFrom<'none' | 'record' | 'throw'>('none', 'record', 'record', 'throw'),
        gen.constantFrom<'none' | 'live' | 'aborted'>('none', 'live', 'live', 'aborted'),
      ),
      ([onResult, signal]) => ({ op: 'request', onResult, signal }),
    ),
  ],
  [2, gen.map(pick, n => ({ op: 'abort', pick: n }))],
  [
    10,
    gen.map(gen.tuple(target, shape, gen.bool(0.8), glue), ([to, form, versioned, glued]) => ({
      op: 'reply',
      target: to,
      shape: form,
      versioned,
      glue: glued,
    })),
  ],
  [
    3,
    gen.map(
      gen.tuple(
        gen.constantFrom<'session/update' | 'boom'>('session/update', 'session/update', 'boom'),
        gen.constantFrom<'absent' | 'null'>('absent', 'null'),
        glue,
      ),
      ([method, id, glued]) => ({ op: 'notify', method, id, glue: glued }),
    ),
  ],
  [
    4,
    gen.map(
      gen.tuple(
        gen.constantFrom<'number' | 'text' | 'empty' | 'pending' | 'true' | 'object' | 'array'>(
          'number',
          'text',
          'empty',
          'pending',
          'true',
          'object',
          'array',
        ),
        pick,
        gen.constantFrom<Behaviour>('value', 'void', 'null', 'rpc', 'rpc-data', 'error', 'throw', 'hang'),
        glue,
      ),
      ([id, n, behaviour, glued]) => ({ op: 'ask', id, pick: n, behaviour, glue: glued }),
    ),
  ],
  [3, gen.map(gen.tuple(gen.constantFrom(...JUNK), glue), ([line, glued]) => ({ op: 'junk', line, glue: glued }))],
  [1, gen.constant({ op: 'exit' })],
)

const LONG = 'm'.repeat(5000)
/** Stands for any text where the wire words a failure itself. */
const ANY_TEXT: string = expect.any(String)
const serialOf = (params: unknown): number => (isRecord(params) && typeof params.n === 'number' ? params.n : -1)
const BAD_ID = { true: true, object: { a: 1 }, array: [0], null: null } as const

/** How a reply of that form ends the request it answers, and whether it counts as a line that was not understood. */
function ending(form: Shape, onResult: 'none' | 'record' | 'throw'): { outcome: Outcome; noise: number; handed: unknown[] } {
  const resolved = (result: unknown) => ({
    outcome: { status: 'resolved' as const, value: result },
    noise: onResult === 'throw' ? 1 : 0,
    handed: onResult === 'none' ? [] : [result],
  })
  const broken = {
    outcome: {
      status: 'rejected' as const,
      error: 'rpc' as const,
      code: RPC.internal,
      message: ANY_TEXT,
      data: undefined,
    },
    noise: 1,
    handed: [],
  }
  switch (form.kind) {
    case 'result':
    case 'result-null-error':
    case 'result-text-error':
      return resolved(form.value)
    case 'bare':
    case 'error-text':
      return broken
    case 'error':
    case 'both':
    default:
      return {
        outcome: {
          status: 'rejected',
          error: 'rpc',
          code: form.kind === 'both' || form.code === 'number' ? -32050 : RPC.internal,
          message:
            form.kind === 'both' || form.message === 'text'
              ? 'agent said no'
              : form.message === 'long'
                ? LONG.slice(0, 4000)
                : 'Agent error',
          data: form.kind === 'error' && form.data ? { why: 'because' } : undefined,
        },
        noise: 0,
        handed: [],
      }
  }
}

function replyFrame(id: unknown, form: Shape, versioned: boolean): Record<string, unknown> {
  const frame: Record<string, unknown> = { ...(versioned ? { jsonrpc: '2.0' } : {}), ...(id === undefined ? {} : { id }) }
  switch (form.kind) {
    case 'result':
      return { ...frame, result: form.value }
    case 'bare':
      return frame
    case 'error-text':
      return { ...frame, error: 'boom' }
    case 'result-null-error':
      return { ...frame, result: form.value, error: null }
    case 'result-text-error':
      return { ...frame, result: form.value, error: 'ignored' }
    case 'both':
      return { ...frame, result: form.value, error: { code: -32050, message: 'agent said no' } }
    case 'error':
    default:
      return {
        ...frame,
        error: {
          ...(form.code === 'absent' ? {} : { code: form.code === 'number' ? -32050 : 'E_TEXT' }),
          ...(form.message === 'absent' ? {} : { message: form.message === 'text' ? 'agent said no' : form.message === 'long' ? LONG : 5 }),
          ...(form.data ? { data: { why: 'because' } } : {}),
        },
      }
  }
}

function describeError(error: unknown): Outcome {
  if (error instanceof RpcError) return { status: 'rejected', error: 'rpc', code: error.code, message: error.message, data: error.data }
  if (error instanceof ConnectionClosed) return { status: 'rejected', error: 'closed' }
  return { status: 'rejected', error: error instanceof Error ? error.name : typeof error }
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

interface Sent {
  /** The ID the model expects the wire to have given it; none when nothing was sent. */
  id?: number
  onResult: 'none' | 'record' | 'throw'
  controller?: AbortController
  expected?: Outcome
  state: 'pending' | 'answered' | 'withdrawn' | 'closed' | 'unsent'
  outcomes: Outcome[]
  handed: unknown[]
  expectHanded: unknown[]
}

async function play(ops: readonly Op[]): Promise<void> {
  const notes: Array<[string, unknown]> = []
  const asked: Array<[string, unknown, unknown]> = []
  const exits: ExitInfo[] = []
  const behaviours = new Map<number, Behaviour>()
  const wire = AcpWire.spawn(
    { command: 'no-such-program', args: [], cwd: '/', env: {}, maxLineBytes: 1 << 20, redact: text => text },
    {
      request: (method, params, id) => {
        asked.push([method, params, id])
        switch (behaviours.get(serialOf(params))) {
          case 'value':
            return Promise.resolve({ answered: serialOf(params) })
          case 'void':
            return Promise.resolve(undefined)
          case 'null':
            return Promise.resolve(null)
          case 'rpc':
            return Promise.reject(new RpcError(RPC.methodNotFound, 'no such method'))
          case 'rpc-data':
            return Promise.reject(new RpcError(RPC.invalidParams, 'bad params', { field: 'x' }))
          case 'error':
            return Promise.reject(new Error('secret detail that must not travel'))
          case 'hang':
            return new Promise(() => {})
          case 'throw':
          case undefined:
          default:
            throw new Error('thrown before any promise')
        }
      },
      notification: (method, params) => {
        if (method === 'boom') throw new Error('a handler that fails')
        notes.push([method, params])
      },
      exit: info => void exits.push(info),
    },
  )
  const child = lastChild()

  // The model: what each request of the Host must have come to, what the agent must have been written, and the count.
  const sent: Sent[] = []
  const written: unknown[] = []
  const expectNotes: Array<[string, unknown]> = []
  const expectAsked: Array<[string, unknown, unknown]> = []
  let nextId = 0
  let noise = 0
  let noiseAtExit: number | undefined
  let closed = false
  let serial = 0
  let buffered: string[] = []
  /** Replies to the agent's own requests follow whatever the Host wrote while their frames were read. */
  let replies: unknown[] = []

  const withState = (state: Sent['state']) => sent.filter(entry => entry.state === state)
  const check = () => {
    for (const [index, entry] of sent.entries()) {
      expect(entry.outcomes, `request #${index}`).toEqual(entry.expected ? [entry.expected] : [])
      expect(entry.handed, `onResult of request #${index}`).toEqual(entry.expectHanded)
    }
    expect(child.written).toEqual(written)
    expect(notes).toEqual(expectNotes)
    expect(asked).toEqual(expectAsked)
    expect(wire.noise).toBe(noise)
    expect(exits).toHaveLength(closed ? 1 : 0)
    expect(wire.closed).toBe(closed)
  }
  const flush = async () => {
    if (buffered.length) child.say(Buffer.from(buffered.join('')))
    buffered = []
    await tick()
    written.push(...replies)
    replies = []
    check()
  }
  const frame = async (line: string, glued: boolean) => {
    buffered.push(`${line}\n`)
    if (!glued) await flush()
  }

  const step = async (item: Op): Promise<void> => {
    switch (item.op) {
      case 'request': {
        await flush()
        const controller = item.signal === 'none' ? undefined : new AbortController()
        if (item.signal === 'aborted') controller!.abort()
        const entry: Sent = { onResult: item.onResult, state: 'pending', outcomes: [], handed: [], expectHanded: [] }
        if (controller) entry.controller = controller
        const method = `host/${sent.length}`
        if (closed) {
          entry.state = 'unsent'
          entry.expected = { status: 'rejected', error: 'closed' }
        } else if (item.signal === 'aborted') {
          entry.state = 'unsent'
          entry.expected = { status: 'rejected', error: 'rpc', code: RPC.cancelled, message: 'Request cancelled', data: undefined }
        } else {
          entry.id = nextId++
          written.push({ jsonrpc: '2.0', id: entry.id, method, params: { n: sent.length } })
        }
        sent.push(entry)
        wire
          .request(
            method,
            { n: sent.length - 1 },
            undefined,
            controller?.signal,
            item.onResult === 'none'
              ? undefined
              : result => {
                  entry.handed.push(result)
                  if (item.onResult === 'throw') throw new Error('a caller that fails')
                },
          )
          .then(
            result => void entry.outcomes.push({ status: 'resolved', value: result }),
            (error: unknown) => void entry.outcomes.push(describeError(error)),
          )
        return flush()
      }
      case 'abort': {
        await flush()
        const live = sent.filter(entry => entry.controller && !entry.controller.signal.aborted)
        const entry = live[item.pick % Math.max(1, live.length)]
        if (!entry) return
        if (entry.state === 'pending') {
          entry.state = 'withdrawn'
          entry.expected = { status: 'rejected', error: 'rpc', code: RPC.cancelled, message: 'Request cancelled', data: undefined }
          written.push({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: entry.id } })
        }
        entry.controller!.abort()
        return flush()
      }
      case 'reply': {
        let id: unknown
        let answers: Sent | undefined
        if (item.target.to === 'bad') {
          id = item.target.id === 'absent' ? undefined : BAD_ID[item.target.id]
          if (!closed) noise++
        } else if (item.target.to === 'unknown') id = 5000 + item.target.pick
        else {
          const among = withState(item.target.to === 'text' ? 'pending' : item.target.to)
          const entry = among[item.target.pick % Math.max(1, among.length)]
          if (!entry) id = 5000 + item.target.pick
          // The same digits as text name no request of the Host, whose IDs are numbers.
          else if (item.target.to === 'text') id = String(entry.id)
          else {
            id = entry.id
            if (item.target.to === 'pending') answers = entry
          }
        }
        if (answers && !closed) {
          const end = ending(item.shape, answers.onResult)
          answers.state = 'answered'
          answers.expected = end.outcome
          answers.expectHanded = end.handed
          noise += end.noise
        }
        return frame(JSON.stringify(replyFrame(id, item.shape, item.versioned)), item.glue)
      }
      case 'notify': {
        const params = { n: serial++ }
        if (!closed) {
          if (item.method === 'boom') noise++
          else expectNotes.push([item.method, params])
        }
        return frame(
          JSON.stringify({ jsonrpc: '2.0', method: item.method, params, ...(item.id === 'null' ? { id: null } : {}) }),
          item.glue,
        )
      }
      case 'ask': {
        const n = serial++
        behaviours.set(n, item.behaviour)
        const pending = withState('pending')
        const id =
          item.id === 'number'
            ? item.pick - 2
            : item.id === 'text'
              ? `agent-${item.pick}`
              : item.id === 'empty'
                ? ''
                : item.id === 'pending'
                  ? (pending[item.pick % Math.max(1, pending.length)]?.id ?? 0)
                  : BAD_ID[item.id]
        const params = { n }
        const valid = typeof id === 'string' || typeof id === 'number'
        if (!closed && !valid) noise++
        if (!closed && valid) {
          expectAsked.push(['agent/ask', params, id])
          const reply = { jsonrpc: '2.0', id }
          if (item.behaviour === 'value') replies.push({ ...reply, result: { answered: n } })
          else if (item.behaviour === 'void' || item.behaviour === 'null') replies.push({ ...reply, result: {} })
          else if (item.behaviour === 'rpc') replies.push({ ...reply, error: { code: RPC.methodNotFound, message: 'no such method' } })
          else if (item.behaviour === 'rpc-data')
            replies.push({ ...reply, error: { code: RPC.invalidParams, message: 'bad params', data: { field: 'x' } } })
          else if (item.behaviour !== 'hang') replies.push({ ...reply, error: { code: RPC.internal, message: 'Internal error' } })
        }
        // A request that carries a result as well is still a request: it answers nothing the Host asked.
        return frame(JSON.stringify({ jsonrpc: '2.0', id, method: 'agent/ask', params, result: { not: 'a reply' } }), item.glue)
      }
      case 'junk': {
        if (!closed) noise++
        return frame(item.line, item.glue)
      }
      case 'exit': {
        await flush()
        if (closed) return
        closed = true
        noiseAtExit = noise
        for (const entry of withState('pending')) {
          entry.state = 'closed'
          entry.expected = { status: 'rejected', error: 'closed' }
        }
        child.end(0)
        return flush()
      }
    }
  }

  for (const item of ops) await step(item)
  await step({ op: 'exit' })
  // Every request has ended exactly once, and none is left waiting.
  for (const entry of sent) expect(entry.outcomes).toHaveLength(1)
  expect(exits[0]?.noise).toBe(noiseAtExit || undefined)
  // The IDs the wire gave its requests are the ones the model counted: a reply was matched to the request it named.
  expect(child.written.filter(line => 'method' in line && String(line.method).startsWith('host/')).map(line => line.id)).toEqual(
    sent.flatMap(entry => (entry.id === undefined ? [] : [entry.id])),
  )
}

describe('property: JSON-RPC dispatch of the ACP wire', () => {
  it('ends every request once with its own reply or the exit, answers what the agent asks, and counts what it could not read', async () => {
    await forAllAsync(gen.array(op, { max: 40 }), play, { runs: 300, seed: 0x0acb_d15c })
  })

  it('keeps to the same outcome when replies arrive in bursts with nothing between them', async () => {
    const burst = gen.map(gen.array(op, { min: 8, max: 40 }), list =>
      list.map(item =>
        item.op === 'reply' || item.op === 'notify' || item.op === 'ask' || item.op === 'junk' ? { ...item, glue: true } : item,
      ),
    )
    await forAllAsync(burst, play, { runs: 150, seed: 0x00b0_0575 })
  })
})
