import { afterEach, expect, it, vi } from 'vitest'
import { RPC, RpcError } from '../src/protocol.ts'
import { AcpWire, setLoadLimit } from '../src/wires/acp.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  setLoadLimit(undefined)
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

// An agent whose stdout carries what real ones have sent beside their messages: blank and CRLF lines, IDs of the wrong
// type, a reply nobody waits for, and one message split across two writes.
const AGENT = `
  const out = text => process.stdout.write(text)
  const frame = value => JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n'
  out('\\n   \\r\\n')
  out(frame({ method: 'note', params: { n: 1 } }).replace('\\n', '\\r\\n'))
  out(frame({ id: { a: 1 }, method: 'ask' }))
  out(frame({ id: true, result: {} }))
  out(frame({ id: 999, result: {} }))
  out(frame({ method: 'boom' }))
  out(frame({ id: 'q1', method: 'ask', params: {} }))
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', line => {
      const message = JSON.parse(line)
      if (message.method === 'ping') out(frame({ id: message.id, result: { pong: true } }))
      if (message.id !== 'q1') return
      const split = frame({ method: 'answered', params: message.result })
      out(split.slice(0, 20))
      setTimeout(() => out(split.slice(20)), 30)
    })
`

it('reads the messages among what else an agent writes, counts the rest, and keeps answering', async () => {
  const notes: unknown[] = []
  const wire = AcpWire.spawn(
    { command: process.execPath, args: ['-e', AGENT], cwd: process.cwd(), env: {}, maxLineBytes: 1 << 20, redact: text => text },
    {
      request: method => (method === 'ask' ? Promise.resolve({ ok: true }) : Promise.reject(new RpcError(RPC.methodNotFound, 'no'))),
      notification: (method, params) => {
        if (method === 'boom') throw new Error('a handler that fails must not take the reader down')
        notes.push([method, params])
      },
      exit: () => {},
    },
  )
  cleanups.push(() => wire.stop('kill', 100))
  await expect(wire.request('ping', {}, 5_000)).resolves.toEqual({ pong: true })
  await vi.waitFor(() => expect(notes).toContainEqual(['answered', { ok: true }]), { timeout: 3_000, interval: 10 })
  expect(notes).toEqual([
    ['note', { n: 1 }],
    ['answered', { ok: true }],
  ])
  // The request and the reply whose IDs are no string or number, and the notification whose handler threw.
  expect(wire.noise).toBe(3)
  expect(wire.closed).toBe(false)
})

// An agent that answers `good` properly, `null` with a null result, `bare` with a frame that carries only the id, and
// `text` with an error that is no object.
const SLOPPY = `
  const frame = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n')
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', line => {
      const { id, method } = JSON.parse(line)
      if (method === 'good') frame({ id, result: { ok: true } })
      if (method === 'null') frame({ id, result: null, error: null })
      if (method === 'bare') frame({ id })
      if (method === 'text') frame({ id, error: 'boom' })
    })
`

it('fails a request whose reply carries neither a result nor an error, and goes on answering', async () => {
  const wire = AcpWire.spawn(
    { command: process.execPath, args: ['-e', SLOPPY], cwd: process.cwd(), env: {}, maxLineBytes: 1 << 20, redact: text => text },
    { request: () => Promise.reject(new RpcError(RPC.methodNotFound, 'no')), notification: () => {}, exit: () => {} },
  )
  cleanups.push(() => wire.stop('kill', 100))
  const seen: unknown[] = []
  await expect(wire.request('bare', {}, 5_000, undefined, result => seen.push(result))).rejects.toMatchObject({
    name: 'RpcError',
    code: RPC.internal,
  })
  await expect(wire.request('text', {}, 5_000)).rejects.toMatchObject({ name: 'RpcError', code: RPC.internal })
  // A result that is null is a result, also beside the null error some libraries add.
  await expect(wire.request('null', {}, 5_000)).resolves.toBeNull()
  await expect(wire.request('good', {}, 5_000)).resolves.toEqual({ ok: true })
  // The reply was no result, so nothing was handed on as one; both frames count as lines the protocol could not read.
  expect(seen).toEqual([])
  expect(wire.noise).toBe(2)
  expect(wire.closed).toBe(false)
})

// An agent that replays a session's history in 30 pieces, 20 ms apart, before it answers: of the session asked for
// (`s`), of another one (`other`), or without an end (`endless`).
const REPLAYS = `
  const frame = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n')
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', line => {
      const { id, method, params } = JSON.parse(line)
      if (method !== 'session/load') return
      let left = params.sessionId === 'endless' ? Infinity : 30
      const timer = setInterval(() => {
        if (left-- > 0)
          return frame({ method: 'session/update', params: { sessionId: params.sessionId === 'other' ? 'x' : params.sessionId, update: {} } })
        clearInterval(timer)
        frame({ id, result: { opened: true } })
      }, 20)
    })
`

it('gives a session time to open while its history arrives, to a limit, and no more for silence or after a stop', async () => {
  const wire = AcpWire.spawn(
    { command: process.execPath, args: ['-e', REPLAYS], cwd: process.cwd(), env: {}, maxLineBytes: 1 << 20, redact: text => text },
    { request: () => Promise.reject(new RpcError(RPC.methodNotFound, 'no')), notification: () => {}, exit: () => {} },
  )
  cleanups.push(() => wire.stop('kill', 100))
  const load = (sessionId: string, signal?: AbortSignal) => wire.request('session/load', { sessionId }, 300, signal)
  await expect(load('s')).resolves.toEqual({ opened: true })
  await expect(load('other')).rejects.toMatchObject({ name: 'RequestTimeout', afterMs: undefined })
  const stop = new AbortController()
  const stopped = load('endless', stop.signal)
  stop.abort()
  await expect(stopped).rejects.toMatchObject({ code: RPC.cancelled })
  setLoadLimit(500)
  await expect(load('endless')).rejects.toMatchObject({ name: 'RequestTimeout', afterMs: 500 })
})
