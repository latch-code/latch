import { describe, expect, it } from 'vitest'
import { EdgeBuffers } from '../src/buffers.ts'
import type { EdgeWebSocket } from '../src/platform.ts'

function createRng(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1))
  return { next, int, bool: (p = 0.5) => next() < p }
}

class FakeSocket implements EdgeWebSocket {
  binaryType = 'arraybuffer' as const
  closed = false
  sent: Array<string | ArrayBuffer | Uint8Array> = []
  bufferedAmount = 0
  failNextSend = false
  accept() {}
  addEventListener() {}
  send(data: string | ArrayBuffer | Uint8Array) {
    if (this.closed || this.failNextSend) {
      this.failNextSend = false
      throw new Error('send failed')
    }
    this.sent.push(data)
  }
  close() {
    this.closed = true
  }
}

interface InternalBuffered {
  socket: EdgeWebSocket
  prefix: string
  covered: boolean
  authenticated: boolean
  inputBytes: number
  inputMessages: number
  queuedBytes: number
  queuedMessages: number
  queuedSizes: number[]
  closedAt?: number
  released: boolean
}

function assertAccountingInvariants(buffers: EdgeBuffers, limits: { maxConnections: number; maxCovered: number }) {
  const internal = buffers as unknown as {
    sockets: Map<EdgeWebSocket, InternalBuffered>
    covered: number
    totalBytes: number
    totalMessages: number
  }
  let sumBytes = 0
  let sumMessages = 0
  let sumCovered = 0
  for (const state of internal.sockets.values()) {
    expect(state.inputBytes).toBeGreaterThanOrEqual(0)
    expect(state.inputMessages).toBeGreaterThanOrEqual(0)
    expect(state.queuedBytes).toBeGreaterThanOrEqual(0)
    expect(state.queuedMessages).toBeGreaterThanOrEqual(0)
    expect(state.queuedSizes.length).toBe(state.queuedMessages)
    expect(state.queuedSizes.reduce((a, b) => a + b, 0)).toBe(state.queuedBytes)
    sumBytes += state.inputBytes + state.queuedBytes
    sumMessages += state.inputMessages + state.queuedMessages
    if (state.covered && !state.authenticated && state.closedAt === undefined) sumCovered++
  }
  expect(internal.totalBytes).toBe(sumBytes)
  expect(internal.totalMessages).toBe(sumMessages)
  expect(internal.totalBytes).toBeGreaterThanOrEqual(0)
  expect(internal.totalMessages).toBeGreaterThanOrEqual(0)
  expect(internal.covered).toBe(sumCovered)
  expect(internal.covered).toBeLessThanOrEqual(limits.maxCovered)
  expect(internal.sockets.size).toBeLessThanOrEqual(limits.maxConnections)
}

describe('property: EdgeBuffers state-machine invariants', () => {
  it('preserves exact byte, message, cover, and slot accounting across randomized operation traces', () => {
    const limits = {
      maxConnections: 6,
      maxPerPrefix: 3,
      maxCovered: 3,
      socketBytes: 4096,
      socketMessages: 8,
      objectBytes: 12_288,
      objectMessages: 24,
      socketSendBytes: 8192,
      socketSendRate: 4096,
      preauthSocketBytes: 4096,
      closeHoldMs: 500,
    }
    const prefixes = ['p1', 'p2', 'p3', 'p4']

    for (let trial = 0; trial < 40; trial++) {
      const rng = createRng(0x13579bdf + trial)
      let now = 1000
      const buffers = new EdgeBuffers(() => now, limits)
      const tracked: FakeSocket[] = []

      for (let step = 0; step < 120; step++) {
        const op = rng.int(0, 8)
        if (op === 0 || tracked.length === 0) {
          // accept()
          const socket = new FakeSocket()
          const prefix = prefixes[rng.int(0, prefixes.length - 1)]!
          const covered = rng.bool(0.7)
          const beforeEvicted = buffers.evicted
          const beforeSockets = new Set((buffers as unknown as { sockets: Map<EdgeWebSocket, unknown> }).sockets.keys())
          const result = buffers.accept(socket, prefix, covered)
          for (const victim of result.evict) victim.close()
          if (!result.accepted) {
            // Invariant: a refused accept() must NEVER evict an existing socket as a side effect.
            expect(result.evict).toEqual([])
            expect(buffers.evicted).toBe(beforeEvicted)
            const afterSockets = new Set((buffers as unknown as { sockets: Map<EdgeWebSocket, unknown> }).sockets.keys())
            for (const s of beforeSockets) {
              if (!(s as FakeSocket).closed) expect(afterSockets.has(s)).toBe(true)
            }
          } else {
            tracked.push(socket)
          }
        } else if (op === 1) {
          // advance clock
          now += rng.int(0, 700)
          void buffers.size
        } else {
          const socket = tracked[rng.int(0, tracked.length - 1)]!
          if (op === 2) {
            buffers.authenticate(socket)
          } else if (op === 3) {
            buffers.join(socket)
          } else if (op === 4) {
            buffers.receive(socket, rng.int(1, 2048))
          } else if (op === 5) {
            // Deliberately test over-reporting received() bytes beyond buffered amount to prove clamping.
            buffers.received(socket, rng.int(1, 4096))
          } else if (op === 6) {
            buffers.queue(socket, rng.int(1, 1024))
          } else if (op === 7) {
            const payload = new Uint8Array(rng.int(1, 1024))
            if (rng.bool(0.15)) socket.failNextSend = true
            buffers.write(socket, payload, { queued: rng.bool(0.5) })
          } else {
            buffers.close(socket)
          }
        }
        assertAccountingInvariants(buffers, limits)
      }
    }
  })

  it('never head-of-line blocks held slot release behind an earlier closed socket with pending inputMessages', () => {
    let now = 0
    const buffers = new EdgeBuffers(() => now, { maxConnections: 2, maxPerPrefix: 2, closeHoldMs: 100 })
    const stuck = new FakeSocket()
    const clean = new FakeSocket()
    expect(buffers.accept(stuck, 'a', false).accepted).toBe(true)
    expect(buffers.accept(clean, 'b', false).accepted).toBe(true)
    buffers.receive(stuck, 128)
    buffers.close(stuck)
    now = 50
    buffers.close(clean)
    now = 200
    // `stuck` still has inputMessages > 0 so it stays held, but `clean` (closed later) MUST be released cleanly.
    expect(buffers.size).toBe(1)
    const newcomer = new FakeSocket()
    expect(buffers.accept(newcomer, 'c', false).accepted).toBe(true)
    expect(buffers.size).toBe(2)
  })
})
