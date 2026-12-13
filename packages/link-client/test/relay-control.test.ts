import { Duplex } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import {
  decodeMessage,
  denyBatchDigest,
  encodeFrame,
  encodeMessage,
  routeId,
  WebSocketParser,
  type RelayMessage,
} from '@latch-code/link-wire'
import { RelayControl } from '../src/relay-control.ts'
import { RelaySocket } from '../src/websocket.ts'
import { nodeCrypto } from '../src/crypto.ts'

const mocked = vi.hoisted(() => ({ peer: undefined as unknown }))
vi.mock('../src/websocket.ts', async importOriginal => {
  const original = await importOriginal<typeof import('../src/websocket.ts')>()
  return { ...original, connectRelay: async () => mocked.peer }
})
let control: RelayControl | undefined
afterEach(() => {
  control?.close()
  control = undefined
  vi.useRealTimers()
})
async function fixture() {
  const relayId = new Uint8Array(16).fill(1),
    key = new Uint8Array(32).fill(2),
    id = await routeId(nodeCrypto, await nodeCrypto.publicKey(key)),
    sent: RelayMessage[] = [],
    queue: RelayMessage[] = []
  let waiter: { resolve(value: RelayMessage): void; reject(error: Error): void } | undefined
  const push = (message: RelayMessage) => {
    if (waiter) {
      const pending = waiter
      waiter = undefined
      pending.resolve(message)
    } else queue.push(message)
  }
  mocked.peer = {
    async send(message: RelayMessage) {
      sent.push(message)
      if (message.type === 'hello')
        push({ type: 'challenge', relayId, nonce: new Uint8Array(32), timeMs: Date.now(), requiresToken: false })
      if (message.type === 'register') push({ type: 'registered', token: new Uint8Array(32), routeId: id, status: 0 })
    },
    receive() {
      const value = queue.shift()
      return value
        ? Promise.resolve(value)
        : new Promise<RelayMessage>((resolve, reject) => {
            waiter = { resolve, reject }
          })
    },
    close() {
      waiter?.reject(new Error('closed'))
      waiter = undefined
    },
  }
  control = await RelayControl.connect({ relayId, url: new URL('https://relay.invalid/'), spki: new Uint8Array(32) })
  await control.register({ routeKey: key, day: 20000, alternate: false })
  return { control, id, push, sent }
}
it('settles DENY only for a durable acknowledgement bound to the same route and normalized batch', async () => {
  const { control, id, push, sent } = await fixture(),
    tags = [new Uint8Array(16).fill(2), new Uint8Array(16).fill(1)]
  let settled = false
  const first = control.deny(id, tags).then(value => {
      settled = true
      return value
    }),
    second = control.deny(id, [...tags].reverse())
  await vi.waitFor(() => expect(sent.filter(message => message.type === 'deny')).toHaveLength(1))
  expect(settled).toBe(false)
  const digest = await denyBatchDigest(nodeCrypto, id, tags)
  push({ type: 'deny-ack', routeId: id, digest, count: 4 })
  expect((await first).count).toBe(4)
  expect(await second).toEqual(await first)
})
it('keeps lost or mismatched acknowledgements unknown and closes the control channel', async () => {
  const { control, id, push, sent } = await fixture(),
    pending = control.deny(id, [new Uint8Array(16)])
  const rejection = expect(pending).rejects.toThrow('unavailable')
  await vi.waitFor(() => expect(sent.some(message => message.type === 'deny')).toBe(true))
  push({ type: 'deny-ack', routeId: id, digest: new Uint8Array(32), count: 1 })
  await rejection
  expect(control.isClosed()).toBe(true)
})
it('times out an unacknowledged batch without marking delivery complete', async () => {
  const { control, id, sent } = await fixture()
  vi.useFakeTimers()
  const pending = control.deny(id, [new Uint8Array(16)]),
    rejection = expect(pending).rejects.toThrow('result unknown')
  await vi.waitFor(() => expect(sent.some(message => message.type === 'deny')).toBe(true))
  await vi.advanceTimersByTimeAsync(5000)
  await rejection
})
it('closes a silent half-open RelaySocket on probe() timeout and keeps a responsive one open', async () => {
  vi.useFakeTimers()
  const makeStream = () =>
    new Duplex({
      read() {},
      write(_chunk, _encoding, callback) {
        callback()
      },
    })
  const silent = makeStream()
  const deadPeer = new RelaySocket(silent, true, undefined, { version: 2, applicationPing: true })
  deadPeer.probe(500)
  await vi.advanceTimersByTimeAsync(500)
  await expect(deadPeer.receive(10)).rejects.toThrow('Relay transport closed')

  const live = makeStream()
  const livePeer = new RelaySocket(live, true, undefined, { version: 2, applicationPing: true })
  livePeer.probe(500)
  live.push(encodeFrame({ opcode: 2, payload: encodeMessage({ type: 'pong' }, 2) }))
  await vi.advanceTimersByTimeAsync(600)
  // Still open after the probe window because pong arrived.
  live.push(encodeFrame({ opcode: 2, payload: encodeMessage({ type: 'ping' }, 2) }))
  const received = await livePeer.receive(100)
  expect(received.type).toBe('ping')
  livePeer.close()
})
it('throttles rapid RelaySocket.probe() calls above the edge ping floor and closes on heartbeat pongTimeoutMs', async () => {
  vi.useFakeTimers()
  const makeWire = () => {
    const parser = new WebSocketParser(true)
    const pings: RelayMessage[] = []
    const stream = new Duplex({
      read() {},
      write(chunk: Uint8Array, _encoding, callback) {
        for (const frame of parser.feed(chunk)) {
          if (frame.opcode === 2) {
            const msg = decodeMessage(frame.payload, 2)
            if (msg.type === 'ping') pings.push(msg)
          }
        }
        callback()
      },
    })
    return { stream, pings }
  }
  const { stream, pings } = makeWire()
  const peer = new RelaySocket(stream, true, undefined, {
    version: 2,
    applicationPing: true,
    pingIntervalMs: 20_000,
    pongTimeoutMs: 10_000,
  })
  // Rapid probes within the 16 s edge spacing window must not duplicate application pings (which trigger edge 4400).
  peer.probe(4_000)
  await vi.advanceTimersByTimeAsync(1_000)
  peer.probe(4_000)
  expect(pings).toHaveLength(1)
  // Answering with pong satisfies the in-flight probe; another probe right away is deferred until the 16 s window clears.
  stream.push(encodeFrame({ opcode: 2, payload: encodeMessage({ type: 'pong' }, 2) }))
  await vi.advanceTimersByTimeAsync(2_000)
  peer.probe(4_000)
  expect(pings).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(13_100)
  expect(pings).toHaveLength(2)
  // Silence past the deferred probe's 4 s window closes the socket.
  await vi.advanceTimersByTimeAsync(4_100)
  await expect(peer.receive(10)).rejects.toThrow('Relay transport closed')

  // Periodic heartbeat ping also closes the socket when pongTimeoutMs elapses without peer frames.
  const quiet = makeWire()
  const heartbeatPeer = new RelaySocket(quiet.stream, true, undefined, {
    version: 2,
    applicationPing: true,
    pingIntervalMs: 20_000,
    pongTimeoutMs: 5_000,
  })
  await vi.advanceTimersByTimeAsync(20_000)
  expect(quiet.pings).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(5_100)
  await expect(heartbeatPeer.receive(10)).rejects.toThrow('Relay transport closed')
})
