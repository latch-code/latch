import { Duplex } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { encodeFrame, encodeMessage } from '@latch-code/link-wire'
import { RelaySocket, RelayClosed } from '../src/websocket.ts'
import { RelayTunnel } from '../src/tunnel.ts'
const close: Array<() => void> = []
afterEach(() => {
  for (const cleanup of close.splice(0)) cleanup()
  vi.useRealTimers()
})
function fixture(limit = 16384) {
  const writes: Array<(error?: Error | null) => void> = []
  const stream = new Duplex({
    read() {},
    write(_bytes, _encoding, callback) {
      writes.push(callback)
    },
  })
  stream.on('error', () => {})
  const peer = new RelaySocket(stream, false, undefined, {
    sendHighWaterMark: () => limit,
    sendTimeoutMs: 100,
    pingIntervalMs: 25000,
    deadAfterMs: 75000,
  })
  close.push(() => {
    for (const cb of writes.splice(0)) cb()
    peer.close()
    stream.destroy()
  })
  return { peer, writes, stream }
}
it.each([false, true])('drains coalesced DATA in order after a mobile stall (client = %s)', async client => {
  const stream = new Duplex({
    read() {},
    write(_bytes, _encoding, callback) {
      callback()
    },
  })
  const charged: number[] = []
  const peer = new RelaySocket(stream, client, undefined, {
    version: 2,
    receiveHighWaterMark: () => 16_384,
    beforeReceive: async bytes => {
      charged.push(bytes)
      return true
    },
  })
  close.push(() => {
    peer.close()
    stream.destroy()
  })
  peer.markSpliced()
  // TLS can deliver many small padded records in one read after a brief interruption.
  const batch = Array.from({ length: 32 }, (_, index) =>
    encodeFrame(
      { opcode: 2, payload: encodeMessage({ type: 'data', data: new Uint8Array(1024).fill(index) }, 2) },
      client ? undefined : Uint8Array.of(1, 2, 3, 4),
    ),
  )
  const first = peer.receive()
  const bytes = Buffer.concat(batch)
  stream.push(bytes.subarray(0, 73))
  stream.push(bytes.subarray(73, -5))
  stream.push(bytes.subarray(-5))
  expect(await first).toEqual({ type: 'data', data: new Uint8Array(1024) })
  expect(peer.closeError()).toBeUndefined()
  expect(stream.isPaused()).toBe(true)
  expect(peer.metrics().bufferedBytes).toBeGreaterThanOrEqual(31 * 1024)
  for (let index = 1; index < batch.length; index++) {
    const message = await peer.receive()
    expect(message.type === 'data' && message.data[0]).toBe(index)
  }
  expect(stream.isPaused()).toBe(false)
  expect(charged).toEqual(batch.map(frame => frame.length))
  expect(peer.metrics()).toMatchObject({ bufferedBytes: 0, readWireBytes: bytes.length })
})
it('keeps the pre-authentication receive queue bounded even if the whole burst fits in a single read', async () => {
  const { peer, stream } = fixture()
  const frame = encodeFrame({ opcode: 2, payload: encodeMessage({ type: 'hello' }) }, new Uint8Array(4))
  stream.push(Buffer.concat(Array.from({ length: 18 }, () => frame)))
  await vi.waitFor(() => expect(peer.closeError()).toMatchObject({ closeCode: 4400 }))
})
it('keeps physical relay closure pending after protocol close until the underlying stream really exits', async () => {
  let release: (error?: Error | null) => void = () => {}
  const stream = new Duplex({
      read() {},
      write(_bytes, _encoding, callback) {
        callback()
      },
      destroy(_error, callback) {
        release = callback
      },
    }),
    peer = new RelaySocket(stream, false),
    settled = vi.fn()
  void peer.closed.then(settled)
  peer.close()
  await Promise.resolve()
  expect(settled).not.toHaveBeenCalled()
  stream.destroy()
  await Promise.resolve()
  expect(settled).not.toHaveBeenCalled()
  release()
  await peer.closed
  expect(settled).toHaveBeenCalledTimes(1)
})
it('bounds server queued frames at the adaptive limit and fails only that peer', async () => {
  const slow = fixture(),
    healthy = fixture(65536)
  const first = slow.peer.send({ type: 'data', data: new Uint8Array(16384) }).catch(error => error)
  await Promise.resolve()
  expect(slow.peer.metrics().pendingWriteBytes).toBeGreaterThan(16384)
  await expect(slow.peer.send({ type: 'data', data: new Uint8Array(16384) })).rejects.toThrow('send limit')
  expect(await slow.peer.receive().catch(error => error)).toBeInstanceOf(RelayClosed)
  slow.writes.shift()?.()
  await first
  const next = healthy.peer.send({ type: 'data', data: new Uint8Array([1]) })
  await Promise.resolve()
  healthy.writes.shift()?.()
  await next
  expect(healthy.peer.metrics()).toMatchObject({ pendingWriteBytes: 0, writtenBytes: 4 })
})
it('fails a blocked send by its deadline while retaining actual bytes until its entered callback settles', async () => {
  const f = fixture()
  await expect(f.peer.send({ type: 'data', data: new Uint8Array([1]) })).rejects.toThrow('stalled')
  expect(f.peer.metrics().pendingWriteBytes).toBe(4)
  f.writes.shift()?.()
  await Promise.resolve()
  expect(f.peer.metrics().pendingWriteBytes).toBe(0)
})
it('relinquishes relay heartbeats only when a verified splice becomes a tunnel, while control remains timed', async () => {
  vi.useFakeTimers()
  function ready() {
    const writes: Buffer[] = []
    const stream = new Duplex({
      read() {},
      write(bytes, _encoding, callback) {
        writes.push(Buffer.from(bytes))
        callback()
      },
    })
    const peer = new RelaySocket(stream, false, undefined, { pingIntervalMs: 25000, deadAfterMs: 75000 })
    close.push(() => {
      peer.close()
      stream.destroy()
    })
    return { stream, peer, writes }
  }
  const data = ready(),
    control = ready()
  await vi.advanceTimersByTimeAsync(50000)
  expect(data.writes).toHaveLength(2)
  const tunnel = new RelayTunnel(data.peer)
  data.writes.length = 0
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  expect(data.writes).toHaveLength(0)
  expect(data.stream.destroyed).toBe(false)
  await expect(control.peer.receive()).rejects.toBeInstanceOf(RelayClosed)
  await new Promise<void>((resolve, reject) => tunnel.write(Buffer.from([1]), error => (error ? reject(error) : resolve())))
  expect(data.writes).toHaveLength(1)
  tunnel.destroy()
})

it('reports coverActive only during the 3-second outer cover window so RelayCore awaits steady-state backpressure afterwards', async () => {
  vi.useFakeTimers()
  const writes: Array<(error?: Error | null) => void> = []
  const stream = new Duplex({
    read() {},
    write(_bytes, _encoding, callback) {
      writes.push(callback)
    },
  })
  stream.on('error', () => {})
  const peer = new RelaySocket(stream, false, undefined, {
    version: 2,
    outerPadding: true,
    sendHighWaterMark: () => 16_384,
    sendTimeoutMs: 5_000,
  })
  close.push(() => {
    for (const cb of writes.splice(0)) cb()
    peer.close()
    stream.destroy()
  })
  expect(peer.metrics().coverActive).toBe(true)
  // Drain the 3 s outer cover window.
  for (let t = 0; t < 80; t++) {
    await vi.advanceTimersByTimeAsync(45)
    while (writes.length) writes.shift()?.()
  }
  expect(peer.metrics().coverActive).toBe(false)
})

it('absorbs a sticky pre-splice burst of >= 24 v2 PAD frames in a single read without tripping 4400', async () => {
  const stream = new Duplex({
    read() {},
    write(_bytes, _encoding, callback) {
      callback()
    },
  })
  stream.on('error', () => {})
  const peer = new RelaySocket(stream, true, undefined, { version: 2 })
  close.push(() => {
    peer.close()
    stream.destroy()
  })
  const padFrame = encodeFrame({ opcode: 2, payload: encodeMessage({ type: 'pad', data: new Uint8Array(128) }, 2) })
  const admittedFrame = encodeFrame({ opcode: 2, payload: encodeMessage({ type: 'admitted' }, 2) })
  stream.push(Buffer.concat([...Array.from({ length: 24 }, () => padFrame), admittedFrame]))
  expect(await peer.receive(1_000)).toEqual({ type: 'admitted' })
  expect(peer.closeError()).toBeUndefined()
})

it('drains a 16 KiB inner cell through RelayOuterPadding even when sendHighWaterMark drops to 16 KiB under memory pressure', async () => {
  vi.useFakeTimers()
  const writtenBatches: number[] = []
  const stream = new Duplex({
    read() {},
    write(bytes, _encoding, callback) {
      writtenBatches.push(bytes.length)
      callback()
    },
  })
  stream.on('error', () => {})
  const peer = new RelaySocket(stream, false, undefined, {
    version: 2,
    outerPadding: true,
    sendHighWaterMark: () => 16_384,
    sendTimeoutMs: 5_000,
  })
  close.push(() => {
    peer.close()
    stream.destroy()
  })
  const sending = peer.send({ type: 'data', data: new Uint8Array(16_384) })
  await vi.advanceTimersByTimeAsync(90)
  await sending
  expect(peer.closeError()).toBeUndefined()
  expect(writtenBatches.reduce((sum, size) => sum + size, 0)).toBeGreaterThanOrEqual(20_480)
})
