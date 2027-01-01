import { Duplex } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { PaddedStream } from '../src/padding.ts'
import { encodePaddingCell } from '@latch-code/link-wire'
afterEach(() => vi.useRealTimers())
it('holds a shallow write until its grid and real transport callback, and cancels its timer with the connection', async () => {
  vi.useFakeTimers()
  const cells: Buffer[] = [],
    callbacks: Array<(error?: Error | null) => void> = []
  const transport = new Duplex({
    read() {},
    write(bytes, _encoding, callback) {
      cells.push(Buffer.from(bytes))
      callbacks.push(callback)
    },
  })
  transport.on('error', () => {})
  const socket = new PaddedStream(transport, 'client'),
    done = vi.fn()
  socket.on('error', () => {})
  socket.write(Buffer.alloc(32768, 7), done)
  await vi.advanceTimersByTimeAsync(249)
  expect(cells).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(cells).toHaveLength(1)
  expect(done).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(500)
  expect(cells).toHaveLength(1)
  callbacks.shift()!()
  await vi.advanceTimersByTimeAsync(0)
  expect(done).toHaveBeenCalledOnce()
  socket.destroy()
  await vi.advanceTimersByTimeAsync(1000)
  expect(cells).toHaveLength(1)
  expect(transport.destroyed).toBe(true)
})
it('removes dummy cells and closes invalid cells without delivering application bytes', async () => {
  const transport = new Duplex({
      read() {},
      write(_bytes, _encoding, callback) {
        callback()
      },
    }),
    socket = new PaddedStream(transport, 'host'),
    data = vi.fn()
  socket.on('data', data)
  socket.on('error', () => {})
  transport.push(encodePaddingCell(new Uint8Array()))
  await vi.waitFor(() => expect(socket.readableLength).toBe(0))
  const bad = encodePaddingCell(Uint8Array.of(7))
  bad[1000] = 1
  transport.push(bad)
  await vi.waitFor(() => expect(socket.destroyed).toBe(true))
  expect(data).not.toHaveBeenCalled()
})
function recordingTransport(hold = false) {
  const cells: Array<{ at: number; bytes: Buffer }> = [],
    callbacks: Array<(error?: Error | null) => void> = []
  const transport = new Duplex({
    read() {},
    write(bytes, _encoding, callback) {
      cells.push({ at: performance.now(), bytes: Buffer.from(bytes) })
      if (hold) callbacks.push(callback)
      else callback()
    },
  })
  transport.on('error', () => {})
  return { transport, cells, callbacks }
}
const fakeClock: Parameters<typeof vi.useFakeTimers>[0] = {
  toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
}
it('keeps a bulk connection on its 40ms grid for 3.5 seconds, then sends queued data unclocked without dummy cells', async () => {
  vi.useFakeTimers(fakeClock)
  const { transport, cells } = recordingTransport(),
    socket = new PaddedStream(transport, 'host')
  socket.on('error', () => {})
  socket.enableBulk()
  const start = performance.now()
  let written = 0
  const feed = () => {
    while (written < 4_194_304 && socket.write(Buffer.alloc(16_384, 1))) written += 16_384
  }
  socket.on('drain', () => {
    written += 16_384
    feed()
  })
  feed()
  await vi.advanceTimersByTimeAsync(3460)
  const early = cells.filter(cell => cell.at - start < 3500)
  // One large cell per grid slot: at most 32 KiB per 40 ms, the outer cover's own limit.
  for (const cell of early) expect(early.filter(other => Math.floor(other.at / 40) === Math.floor(cell.at / 40))).toHaveLength(1)
  expect(early.length).toBeLessThanOrEqual(Math.ceil(3500 / 40) + 1)
  await vi.advanceTimersByTimeAsync(200)
  const late = cells.filter(cell => cell.at - start >= 3500)
  expect(late.length).toBeGreaterThan(50)
  expect(late.every(cell => cell.bytes.length === 16_384 && cell.bytes[1]! * 256 + cell.bytes[2]! > 0)).toBe(true)
  expect(socket.traffic().dummyCells).toBe(early.filter(cell => cell.bytes[0] === 129).length)
  socket.destroy()
})
it('drops queued bulk bytes and closes when the guard fails before the next unclocked cell', async () => {
  vi.useFakeTimers(fakeClock)
  const { transport, cells, callbacks } = recordingTransport(true),
    socket = new PaddedStream(transport, 'host')
  socket.on('error', () => {})
  let allowed = true
  socket.guard(() => allowed)
  socket.enableBulk()
  await vi.advanceTimersByTimeAsync(3600)
  while (callbacks.length) callbacks.shift()!()
  const before = cells.length
  socket.write(Buffer.alloc(40_000, 7))
  await vi.advanceTimersByTimeAsync(0)
  expect(cells.length).toBe(before + 1)
  allowed = false
  callbacks.shift()!()
  await vi.advanceTimersByTimeAsync(10)
  expect(socket.destroyed).toBe(true)
  expect(transport.destroyed).toBe(true)
  expect(cells.length).toBe(before + 1)
})

it('cuts idle dummy traffic in adaptive mode while allowing live switching to strict cover and standby', async () => {
  vi.useFakeTimers(fakeClock)
  const { transport, cells } = recordingTransport()
  const socket = new PaddedStream(transport, 'host', { mode: 'adaptive' })
  socket.on('error', () => {})
  // Advance 60 seconds completely idle: warm 10s (40 cells) + 20s at 2s (10 cells) + 30s at 10s (3 cells) ~= 53 cells (vs 240 in strict).
  await vi.advanceTimersByTimeAsync(60_000)
  const afterAdaptive = cells.length
  expect(afterAdaptive).toBeLessThan(65)
  // Switching to standby produces zero dummy cells over the next 30 seconds.
  socket.setStandby(true)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(cells.length).toBe(afterAdaptive)
  // Writing real bytes during standby transmits immediately, then falls silent again after the 2s active tail.
  socket.write(Buffer.from('status-update'))
  await vi.advanceTimersByTimeAsync(100)
  expect(cells.length).toBeGreaterThan(afterAdaptive)
  await vi.advanceTimersByTimeAsync(3_000)
  const afterTail = cells.length
  await vi.advanceTimersByTimeAsync(20_000)
  expect(cells.length).toBe(afterTail)
  // Switching to strict mode immediately resumes 250ms constant cover even if standby was requested.
  socket.setMode('strict')
  await vi.advanceTimersByTimeAsync(5_000)
  expect(cells.length - afterTail).toBeGreaterThanOrEqual(18)
  socket.destroy()
})

it('promotes adaptive payloads to 16 KiB cells immediately when outer cover is skipped, buffers up to 256 KiB, and notifies onLowWater', async () => {
  vi.useFakeTimers(fakeClock)
  const { transport, cells } = recordingTransport()
  const socket = new PaddedStream(transport, 'host', { mode: 'adaptive', outerCovered: false })
  socket.on('error', () => {})
  const activity = {}
  socket.activity(activity, true)
  socket.protect()

  let lowWaterFired = 0
  socket.onLowWater(() => {
    lowWaterFired++
  })

  // Queue 160 KiB (> old 128 KiB limit, <= new 256 KiB limit): must not throw 'Padded write limit'.
  socket.write(Buffer.alloc(160_000, 9))
  expect(socket.queuedBytes()).toBe(160_000)

  // First 40 ms active slot immediately emits a 16 KiB cell despite protect() and < 1 s elapsed.
  await vi.advanceTimersByTimeAsync(40)
  expect(cells[0]?.bytes.length).toBe(16_384)

  // Drain below 32 KiB and confirm onLowWater wakes SSE frame pumpers.
  await vi.advanceTimersByTimeAsync(500)
  expect(socket.queuedBytes()).toBeLessThanOrEqual(16_384)
  expect(lowWaterFired).toBeGreaterThanOrEqual(1)
  socket.destroy()

  // With outerCovered: true, the initial 3.5 s window stays on 1 KiB small cells so outer 4 KiB buckets never fragment.
  const coveredTransport = recordingTransport()
  const coveredSocket = new PaddedStream(coveredTransport.transport, 'host', { mode: 'adaptive', outerCovered: true })
  coveredSocket.on('error', () => {})
  coveredSocket.activity(activity, true)
  coveredSocket.write(Buffer.alloc(8_192, 3))
  await vi.advanceTimersByTimeAsync(40)
  expect(coveredTransport.cells[0]?.bytes.length).toBe(1_024)
  coveredSocket.destroy()
})
