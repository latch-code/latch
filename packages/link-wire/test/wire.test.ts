import { describe, expect, it, vi } from 'vitest'
import {
  concat,
  decodeMessage,
  decodePass,
  encodeFrame,
  encodeMessage,
  encodePass,
  PathGeneration,
  Reader,
  ResumeLog,
  uint,
  WebSocketParser,
  type AdmissionPass,
  type RelayMessage,
} from '../src/index.ts'

describe('bounded binary link records', () => {
  it('rejects overflows, truncated, reserved and trailing fields', () => {
    expect(() => uint(Number.MAX_SAFE_INTEGER + 1, 8)).toThrow()
    expect(() => new Reader(new Uint8Array(1)).number(2)).toThrow()
    expect(() => decodeMessage(new Uint8Array([32, 1, 0]))).toThrow()
    expect(() => decodeMessage(new Uint8Array([65, ...new Uint8Array(48), 3]))).toThrow()
    expect(() => decodeMessage(new Uint8Array([255]))).toThrow()
    const pass: AdmissionPass = {
      pairing: false,
      relayId: new Uint8Array(16),
      day: 1,
      notBefore: 1,
      notAfter: 2,
      routePub: new Uint8Array(32),
      holderPub: new Uint8Array(32),
      tag: new Uint8Array(16),
      signature: new Uint8Array(64),
    }
    expect(encodePass(pass)).toHaveLength(174)
    const reserved = encodePass(pass)
    reserved[1] = 2
    expect(() => decodePass(reserved)).toThrow()
    expect(() => decodePass(concat(encodePass(pass), uint(0, 1)))).toThrow()
  })
  it('round trips every control class with coalesced and fragmented network chunks', () => {
    const messages: RelayMessage[] = [
      { type: 'hello' },
      { type: 'challenge', relayId: new Uint8Array(16), nonce: new Uint8Array(32), timeMs: 1_700_000_000_000, requiresToken: true },
      {
        type: 'register',
        previous: new Uint8Array(32),
        day: 10,
        routePub: new Uint8Array(32),
        signature: new Uint8Array(64),
        regMac: new Uint8Array(16),
        alternate: false,
      },
      { type: 'registration-work', routeId: new Uint8Array(16), nonce: new Uint8Array(32), bits: 22 },
      { type: 'registration-proof', routeId: new Uint8Array(16), nonce: new Uint8Array(32), solution: new Uint8Array(8) },
      { type: 'registered', token: new Uint8Array(32), routeId: new Uint8Array(16), status: 4 },
      { type: 'open', connection: new Uint8Array(8), routeId: new Uint8Array(16) },
      { type: 'attach', routeId: new Uint8Array(16), connection: new Uint8Array(8), nonce: new Uint8Array(16), mac: new Uint8Array(16) },
      { type: 'attached' },
      { type: 'admitted' },
      { type: 'deny', routeId: new Uint8Array(16), tags: [new Uint8Array(16)] },
      { type: 'deny-ack', routeId: new Uint8Array(16), digest: new Uint8Array(32), count: 8192 },
      { type: 'drop', routeId: new Uint8Array(16) },
      { type: 'depart', state: 2 },
      { type: 'unavailable', state: 1, since: 1 },
      { type: 'goaway', reason: 3, retryAfterMs: 5000 },
      { type: 'spliced', connection: new Uint8Array(8), passTag: new Uint8Array(16) },
      { type: 'data', data: new Uint8Array(16_384).fill(7) },
    ]
    const bytes = concat(
      ...messages.map(message => encodeFrame({ opcode: 2, payload: encodeMessage(message) }, new Uint8Array([4, 3, 2, 1]))),
    )
    for (const size of [1, 7, bytes.length]) {
      const parser = new WebSocketParser(true),
        output: RelayMessage[] = []
      for (let at = 0; at < bytes.length; at += size)
        for (const frame of parser.feed(bytes.slice(at, at + size))) output.push(decodeMessage(frame.payload))
      expect(output).toEqual(messages)
    }
    expect(() => new WebSocketParser(true).feed(new Uint8Array([0x82, 0]))).toThrow()
    expect(() => new WebSocketParser(false).feed(new Uint8Array([0x02, 0]))).toThrow()
    expect(() => new WebSocketParser(false).feed(new Uint8Array([0x82, 127, 0, 0, 0, 0, 0, 2, 0, 0]))).toThrow()
  })
  it('owns the partial frame when a Node socket reuses the previous input buffer', () => {
    const parser = new WebSocketParser(true)
    const frame = encodeFrame({ opcode: 2, payload: Uint8Array.of(1, 2, 3, 4) }, Uint8Array.of(1, 2, 3, 4))
    const head = Buffer.from(frame.subarray(0, -1))
    expect(parser.feed(head)).toEqual([])
    head.fill(0)
    expect(parser.feed(frame.subarray(-1))).toEqual([{ opcode: 2, payload: Uint8Array.of(1, 2, 3, 4) }])
  })
  it('copies a fragmented relay frame in linear space across small reads', () => {
    const parser = new WebSocketParser(true)
    const frame = encodeFrame({ opcode: 2, payload: new Uint8Array(16_385).fill(7) }, Uint8Array.of(1, 2, 3, 4))
    const copy = vi.spyOn(Uint8Array.prototype, 'set')
    let copied = 0,
      received = 0
    try {
      for (let at = 0; at < frame.length; at += 64) received += parser.feed(frame.subarray(at, at + 64)).length
      for (const [bytes] of copy.mock.calls) copied += bytes.length
    } finally {
      copy.mockRestore()
    }
    expect(received).toBe(1)
    expect(copied).toBeLessThan(frame.length * 4)
  })
  it.each(['data', 'pad'] as const)('only shares %s storage when the decoder takes ownership of the frame', type => {
    const source = Buffer.from(encodeMessage({ type, data: new Uint8Array(16_384).fill(42) }, 2))
    const copied = decodeMessage(source, 2)
    const owned = decodeMessage(source, 2, 'owned')
    if (copied.type !== type || owned.type !== type) throw new Error('Expected a payload')
    expect(owned.data.buffer).toBe(source.buffer)
    source.fill(0)
    expect(copied.data[0]).toBe(42)
    expect(owned.data[0]).toBe(0)
    expect(() => decodeMessage(new Uint8Array(16_386).fill(type === 'data' ? 0 : 1), 2, 'owned')).toThrow()
    if (type === 'pad') expect(() => decodeMessage(Uint8Array.of(1), 1, 'owned')).toThrow()
  })
  it('pauses at exact frame boundaries across a fragmented header and a read larger than the parser buffer', () => {
    const parser = new WebSocketParser(true)
    const frames = Array.from({ length: 6 }, (_, i) =>
      encodeFrame({ opcode: 2, payload: new Uint8Array(16_385).fill(i) }, Uint8Array.of(1, 2, 3, 4)),
    )
    const bytes = concat(...frames, Uint8Array.of(0x02, 0x80))
    expect(parser.feed(bytes.subarray(0, 3))).toEqual([])
    const seen: number[] = []
    let start = 3
    for (const count of [5, 1]) {
      const stop = seen.length + count
      start += parser.feedWhile(bytes.subarray(start), frame => {
        seen.push(frame.payload[0])
        return seen.length < stop
      })
      expect(start).toBe(frames[0].length * stop)
    }
    expect(seen).toEqual([0, 1, 2, 3, 4, 5])
    expect(() => parser.feed(bytes.subarray(start))).toThrow('Invalid WebSocket header')
  })
  it('returns missed events or an explicit checkpoint across compaction and Host epochs', () => {
    const log = new ResumeLog<string>('boot-a', 2)
    log.append('one')
    log.append('two')
    log.append('three')
    expect(log.resume('boot-a', 1, () => 'snapshot')).toMatchObject({
      kind: 'events',
      events: [
        { sequence: 2, value: 'two' },
        { sequence: 3, value: 'three' },
      ],
    })
    expect(log.resume('boot-a', 0, () => 'snapshot')).toMatchObject({ kind: 'snapshot', value: 'snapshot', sequence: 3 })
    expect(log.resume('boot-old', 3, () => 'snapshot')).toMatchObject({ kind: 'snapshot' })
    const generation = new PathGeneration(),
      first = generation.begin()
    generation.changeNetwork()
    expect(generation.current(first)).toBe(false)
  })
  it('evicts by bytes as well as event count and never accepts an oversized or invalid measurement', () => {
    const log = new ResumeLog<string>('bounded', 4, { maxBytes: 5, measure: value => value.length })
    log.append('123')
    log.append('456')
    expect(log.currentSequence()).toBe(2)
    expect(log.resume('bounded', 0, () => 'snapshot').kind).toBe('snapshot')
    expect(log.resume('bounded', 1, () => 'snapshot')).toMatchObject({ kind: 'events', events: [{ sequence: 2, value: '456' }] })
    expect(() => log.append('123456')).toThrow()
    expect(log.currentSequence()).toBe(2)
    expect(() => new ResumeLog('invalid', 1, { maxBytes: 0, measure: () => 0 })).toThrow()
  })
})
