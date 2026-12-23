import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeHostApi } from './host-api.ts'
import { SIMULATOR_STREAM, type SimulatorInputEvent, type SimulatorLiveDescription } from '@latch-code/protocol'
import {
  InputSender,
  LiveReader,
  chooseCodec,
  deviceInput,
  deviceKey,
  deviceToPointer,
  inputReason,
  parseControl,
  parseDescription,
  parseOwner,
  pointerToDevice,
  queueInput,
  streamQuery,
  uprightSize,
  uprightTransform,
  writtenTouch,
} from '../src/panel/device/live.ts'
import { watchLiveScreen, type LiveStats } from '../src/panel/device/liveStream.ts'

const PORTRAIT: SimulatorLiveDescription = {
  codec: 'h264',
  codecString: 'avc1.4d001f',
  config: 'AU0=',
  width: 588,
  height: 1280,
  points: { width: 402, height: 874 },
  source: { width: 1206, height: 2622 },
  orientation: 1,
}

function message(type: number, timestamp: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(13 + payload.length)
  const view = new DataView(out.buffer)
  view.setUint8(0, type)
  view.setBigUint64(1, BigInt(timestamp))
  view.setUint32(9, payload.length)
  out.set(payload, 13)
  return out
}

/** Where a framebuffer pixel lands once the transform is applied. */
function apply(matrix: [number, number, number, number, number, number], x: number, y: number) {
  const [a, b, c, d, e, f] = matrix
  return { x: a * x + c * y + e, y: b * x + d * y + f }
}

describe('the live stream on the page', () => {
  it('splits messages whatever the chunk boundaries, and refuses an unknown type', () => {
    const description = new TextEncoder().encode(JSON.stringify(PORTRAIT))
    const bytes = new Uint8Array([
      ...message(SIMULATOR_STREAM.description, 0, description),
      ...message(SIMULATOR_STREAM.key, 33_000, new Uint8Array([1, 2, 3])),
    ])
    const reader = new LiveReader()
    const got = [...reader.push(bytes.subarray(0, 5)), ...reader.push(bytes.subarray(5, 30)), ...reader.push(bytes.subarray(30))]
    expect(got.map(item => [item.type, item.timestamp, item.payload.length])).toEqual([
      [1, 0, description.length],
      [3, 33_000, 3],
    ])
    expect(got[1].payload.buffer).toBe(bytes.buffer)
    expect(Array.from(got[1].payload)).toEqual([1, 2, 3])
    expect(parseDescription(got[0]!.payload)).toEqual(PORTRAIT)
    expect(() => new LiveReader().push(message(0x42, 0, new Uint8Array()))).toThrow()
    expect(parseDescription(new TextEncoder().encode('{"codec":"vp9"}'))).toBeUndefined()
  })

  it('reads a large picture across network chunks and consumes the headers after it', () => {
    const payload = Uint8Array.from({ length: 2 * 1024 * 1024 + 19 }, (_, index) => index & 0xff)
    const frame = message(SIMULATOR_STREAM.jpeg, 310_000, payload)
    const owner = message(SIMULATOR_STREAM.control, 0, new Uint8Array([1]))
    const end = message(SIMULATOR_STREAM.end, 0, new Uint8Array())
    const bytes = new Uint8Array(frame.length + owner.length + end.length)
    bytes.set(frame)
    bytes.set(owner, frame.length)
    bytes.set(end, frame.length + owner.length)
    const reader = new LiveReader()
    expect(reader.push(bytes.subarray(0, 9))).toEqual([])
    for (let offset = 9; offset < 2 * 1024 * 1024; offset += 4096) {
      expect(reader.push(bytes.subarray(offset, Math.min(offset + 4096, 2 * 1024 * 1024)))).toEqual([])
    }
    const messages = reader.push(bytes.subarray(2 * 1024 * 1024))
    expect(messages.map(item => [item.type, item.timestamp, item.payload.length])).toEqual([
      [SIMULATOR_STREAM.jpeg, 310_000, payload.length],
      [SIMULATOR_STREAM.control, 0, 1],
      [SIMULATOR_STREAM.end, 0, 0],
    ])
    expect(Buffer.compare(messages[0]!.payload, payload)).toBe(0)
  })

  it('asks for H.264 only where VideoDecoder exists', () => {
    expect(chooseCodec({ VideoDecoder: class {} })).toBe('h264')
    expect(chooseCodec({})).toBe('jpeg')
    expect(streamQuery('h264')).toBe('codec=h264&fps=60&size=1280')
    expect(streamQuery('jpeg')).toBe('codec=jpeg&fps=20&size=960')
  })

  it('draws turned content upright: the content’s top-left lands at the canvas’s top-left', () => {
    // 3: the content's top is at the framebuffer's left, so its top-left corner is the framebuffer's bottom-left.
    const three = { ...PORTRAIT, orientation: 3 as const }
    expect(uprightSize(three)).toEqual({
      pixels: { width: 1280, height: 588 },
      points: { width: 874, height: 402 },
      device: { width: 2622, height: 1206 },
    })
    expect(apply(uprightTransform(three), 0, 1280)).toEqual({ x: 0, y: 0 })
    expect(apply(uprightTransform(three), 588, 0)).toEqual({ x: 1280, y: 588 })
    // 4: the content's top is at the framebuffer's right, its top-left the framebuffer's top-right.
    const four = { ...PORTRAIT, orientation: 4 as const }
    expect(apply(uprightTransform(four), 588, 0)).toEqual({ x: 0, y: 0 })
    expect(apply(uprightTransform(four), 0, 1280)).toEqual({ x: 1280, y: 588 })
    expect(apply(uprightTransform({ ...PORTRAIT, orientation: 2 }), 588, 1280)).toEqual({ x: 0, y: 0 })
    expect(apply(uprightTransform(PORTRAIT), 10, 20)).toEqual({ x: 10, y: 20 })
  })
})

describe('live picture recovery', () => {
  let stop: (() => void) | undefined
  afterEach(() => {
    stop?.()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function watch() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const feeds: ReadableStreamDefaultController<Uint8Array>[] = []
    const requestKey = vi.fn()
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/keyframe')) {
        requestKey()
        return new Response()
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            feeds.push(controller)
          },
        }),
      )
    })
    const stats = vi.fn<(stats: LiveStats) => void>()
    const display = { draw: vi.fn(() => true), reset: vi.fn(), owner: vi.fn(), unavailable: vi.fn(), stats }
    stop = watchLiveScreen(fakeHostApi(), 'test', display)
    const send = (type: number, stamp: number, payload = new Uint8Array([1])) => feeds.at(-1)!.enqueue(message(type, stamp, payload))
    const describeFrame = (codec: 'jpeg' | 'h264') =>
      send(SIMULATOR_STREAM.description, 0, new TextEncoder().encode(JSON.stringify({ ...PORTRAIT, codec })))
    return { display, feeds, requestKey, send, describeFrame }
  }

  it('retires a stalled first decode, closes the late bitmap and leaves a successfully drawn still screen alone', async () => {
    let release!: () => void
    const close = vi.fn()
    const late = new Promise(resolve => {
      release = () => resolve({ close })
    })
    vi.stubGlobal('createImageBitmap', vi.fn().mockReturnValueOnce(late).mockResolvedValue({ close: vi.fn() }))
    const { feeds, display, send, describeFrame } = watch()
    describeFrame('jpeg')
    send(SIMULATOR_STREAM.jpeg, 1)
    await vi.advanceTimersByTimeAsync(8_150)
    expect(feeds).toHaveLength(2)
    expect(display.draw).not.toHaveBeenCalled()
    describeFrame('jpeg')
    send(SIMULATOR_STREAM.jpeg, 2)
    await vi.advanceTimersByTimeAsync(0)
    expect(display.draw).toHaveBeenCalledOnce()
    release()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(close).toHaveBeenCalledOnce()
    expect(display.draw).toHaveBeenCalledOnce()
    expect(feeds).toHaveLength(2)
  })

  it('falls back after four unpainted streams even when descriptions and control keep arriving', async () => {
    const { display, feeds, send, describeFrame } = watch()
    for (let round = 0; round < 4; round++) {
      describeFrame('jpeg')
      await vi.advanceTimersByTimeAsync(5_000)
      send(SIMULATOR_STREAM.control, 0)
      describeFrame('jpeg')
      await vi.advanceTimersByTimeAsync(3_150)
    }
    expect(feeds).toHaveLength(4)
    expect(display.draw).not.toHaveBeenCalled()
    expect(display.unavailable).toHaveBeenCalledWith('disconnected')
  })

  it('keeps the H.264 reference chain when the last frame was shown and defers a throttled keyframe request', async () => {
    const flush = vi.fn(async () => {})
    let output!: (stamp: number) => void
    vi.stubGlobal(
      'VideoDecoder',
      class {
        state = 'configured'
        decodeQueueSize = 0
        flush = flush
        configure = vi.fn()
        close = vi.fn()
        decode = vi.fn()
        constructor(callbacks: { output(frame: { timestamp: number; close(): void }): void }) {
          output = stamp => callbacks.output({ timestamp: stamp, close: vi.fn() })
        }
      },
    )
    vi.stubGlobal('EncodedVideoChunk', vi.fn())
    const { send, describeFrame, requestKey, display } = watch()
    describeFrame('h264')
    send(SIMULATOR_STREAM.key, 1)
    await vi.advanceTimersByTimeAsync(0)
    output(1)
    await vi.advanceTimersByTimeAsync(100)
    expect(flush).not.toHaveBeenCalled()
    send(SIMULATOR_STREAM.delta, 2)
    await vi.advanceTimersByTimeAsync(55)
    expect(flush).toHaveBeenCalledOnce()
    output(2)
    send(SIMULATOR_STREAM.delta, 3)
    await vi.advanceTimersByTimeAsync(5)
    expect(requestKey).toHaveBeenCalledOnce()
    send(SIMULATOR_STREAM.key, 4)
    await vi.advanceTimersByTimeAsync(55)
    output(4)
    send(SIMULATOR_STREAM.delta, 5)
    send(SIMULATOR_STREAM.delta, 6)
    await vi.advanceTimersByTimeAsync(500)
    expect(requestKey).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(500)
    expect(requestKey).toHaveBeenCalledTimes(2)
    expect(display.draw).toHaveBeenCalledTimes(3)
    // Counted since watching began; frames after the first say nothing.
    expect(display.stats).toHaveBeenLastCalledWith({ firstFrameMs: 0, flushes: 2, keyframes: 2 })
    expect(display.stats).toHaveBeenCalledTimes(5)
  })

  it('measures the first frame of each attempt once, never carrying an earlier attempt’s over', async () => {
    vi.stubGlobal('VideoDecoder', undefined)
    vi.stubGlobal('createImageBitmap', async () => ({ close: vi.fn() }))
    const { feeds, display, send, describeFrame } = watch()
    await vi.advanceTimersByTimeAsync(400)
    describeFrame('jpeg')
    send(SIMULATOR_STREAM.jpeg, 1)
    await vi.advanceTimersByTimeAsync(0)
    send(SIMULATOR_STREAM.jpeg, 2)
    await vi.advanceTimersByTimeAsync(0)
    expect(display.draw).toHaveBeenCalledTimes(2)
    expect(display.stats.mock.calls).toEqual([[{ firstFrameMs: 400, flushes: 0, keyframes: 0 }]])
    feeds.at(-1)!.close()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(150)
    expect(feeds).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(70)
    describeFrame('jpeg')
    send(SIMULATOR_STREAM.jpeg, 3)
    await vi.advanceTimersByTimeAsync(0)
    expect(display.stats.mock.calls.slice(1)).toEqual([[{ firstFrameMs: 70, flushes: 0, keyframes: 0 }]])
  })

  it('leaves the first frame out while a reopened stream still waits for its keyframe', async () => {
    let output!: (stamp: number) => void
    vi.stubGlobal(
      'VideoDecoder',
      class {
        state = 'configured'
        decodeQueueSize = 0
        flush = vi.fn(async () => {})
        configure = vi.fn()
        close = vi.fn()
        decode = vi.fn()
        constructor(callbacks: { output(frame: { timestamp: number; close(): void }): void }) {
          output = stamp => callbacks.output({ timestamp: stamp, close: vi.fn() })
        }
      },
    )
    vi.stubGlobal('EncodedVideoChunk', vi.fn())
    const { feeds, display, requestKey, send, describeFrame } = watch()
    describeFrame('h264')
    send(SIMULATOR_STREAM.key, 1)
    await vi.advanceTimersByTimeAsync(0)
    output(1)
    feeds.at(-1)!.close()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(150)
    expect(feeds).toHaveLength(2)
    describeFrame('h264')
    send(SIMULATOR_STREAM.delta, 2)
    await vi.advanceTimersByTimeAsync(5)
    expect(requestKey).toHaveBeenCalledOnce()
    expect(display.stats).toHaveBeenLastCalledWith({ flushes: 0, keyframes: 1 })
    expect(display.stats.mock.lastCall![0]).not.toHaveProperty('firstFrameMs')
  })
})

describe('a pointer on the picture', () => {
  const points = { width: 402, height: 874 }

  it('lands in device points at any zoom', () => {
    // Fit: the canvas is 201 × 437 CSS pixels, half a point each.
    expect(pointerToDevice({ x: 100.5 + 10, y: 80 + 20 }, { left: 10, top: 20, width: 201, height: 437 }, points)).toEqual({
      x: 201,
      y: 160,
    })
    // 200%: twice the 1:1 size at a pixel ratio of 2, so a CSS pixel is a point… times 402/804.
    expect(pointerToDevice({ x: 402, y: 320 }, { left: 0, top: 0, width: 804, height: 1748 }, points)).toEqual({ x: 201, y: 160 })
    expect(pointerToDevice({ x: 0, y: 0 }, { left: 0, top: 0, width: 402, height: 874 }, points)).toEqual({ x: 0, y: 0 })
    expect(pointerToDevice({ x: 402, y: 874 }, { left: 0, top: 0, width: 402, height: 874 }, points)).toEqual({ x: 402, y: 874 })
  })

  it('letterboxes by the picture’s own pixels, which an encoder rounds to even sizes', () => {
    // 220 × 480 pixels for 402 × 874 points: drawn 201 × 438.5 in a 201 × 440 box, 0.75 pixels of bar above and below.
    const at = pointerToDevice({ x: 100.5, y: 0.75 + 80.25 }, { left: 0, top: 0, width: 201, height: 440 }, points, {
      width: 220,
      height: 480,
    })
    expect(at).toEqual({ x: 201, y: 160 })
  })

  it('accounts for letterboxing, and is outside the picture in the bars', () => {
    // A box wider than the picture: bars left and right.
    const box = { left: 0, top: 0, width: 1000, height: 874 }
    expect(pointerToDevice({ x: 299 + 201, y: 160 }, box, points)).toEqual({ x: 201, y: 160 })
    expect(pointerToDevice({ x: 100, y: 160 }, box, points)).toBeUndefined()
    expect(pointerToDevice({ x: 10, y: 10 }, { left: 0, top: 0, width: 0, height: 0 }, points)).toBeUndefined()
  })

  it('uses the turned content’s own frame, as idb does (checked on iOS 27.2)', () => {
    const turned = uprightSize({ ...PORTRAIT, orientation: 3 }).points
    expect(turned).toEqual({ width: 874, height: 402 })
    // In landscape Safari idb's (201, 160) was the content's (201, 160): the panel shows the content upright, so a
    // pointer at that place of the picture is that point.
    expect(pointerToDevice({ x: 201 / 2, y: 160 / 2 }, { left: 0, top: 0, width: 437, height: 201 }, turned)).toEqual({ x: 201, y: 160 })
  })

  it('puts the acknowledged touch on the turned, zoomed picture within its letterbox', () => {
    const { points, pixels } = uprightSize({ ...PORTRAIT, orientation: 4 })
    const box = { left: 30, top: 100, width: 950, height: 400 }
    const point = { x: 201, y: 160 }
    const pointer = deviceToPointer(point, box, points, pixels)!
    expect(pointerToDevice(pointer, box, points, pixels)).toEqual(point)
  })
})

describe('input to the Host', () => {
  it('accepts the owner enum and only shows a point the receipt says was written', () => {
    expect(parseOwner(new Uint8Array([0]))).toBe('none')
    expect(parseOwner(new Uint8Array([1]))).toBe('you')
    expect(parseOwner(new Uint8Array([2]))).toBe('other')
    const [control] = new LiveReader().push(message(SIMULATOR_STREAM.control, 0, new Uint8Array([3])))
    expect(parseOwner(control!.payload)).toBe('agent')
    expect(parseOwner(new Uint8Array([4]))).toBeUndefined()
    expect(parseOwner(new Uint8Array([1, 2]))).toBeUndefined()
    expect(() => new LiveReader().push(message(SIMULATOR_STREAM.control, 0, new Uint8Array([1, 2])))).toThrow()
    const events: SimulatorInputEvent[] = [
      { type: 'touch', phase: 'down', x: 1, y: 2 },
      { type: 'key', key: 'return' },
      { type: 'touch', phase: 'up', x: 3, y: 4 },
    ]
    expect(writtenTouch({ written: 3, touchIndex: 2 }, events)).toBe(events[2])
    for (const receipt of [
      { written: 0, touchIndex: 0 },
      { written: 2 },
      { written: 4, touchIndex: 0 },
      { written: 2, touchIndex: 1 },
      { written: 2, touchIndex: 3 },
      { written: 2, touchIndex: 0.5 },
    ])
      expect(writtenTouch(receipt, events)).toBeUndefined()
  })

  it('coalesces a long drag while waiting for control, retaining the original last move for feedback', () => {
    const down = { type: 'touch', phase: 'down', x: 1, y: 1 } as const
    const move = { type: 'touch', phase: 'move', x: 20, y: 30 } as const
    const up = { type: 'touch', phase: 'up', x: 20, y: 30 } as const
    const waiting: SimulatorInputEvent[] = [down]
    for (let index = 0; index < 1_000; index++) queueInput(waiting, { ...move, y: index })
    queueInput(waiting, move)
    queueInput(waiting, up)
    queueInput(waiting, { type: 'text', text: 'a'.repeat(63) })
    queueInput(waiting, { type: 'text', text: 'b' })
    queueInput(waiting, { type: 'text', text: 'c' })
    expect(waiting).toEqual([down, move, up, { type: 'text', text: 'a'.repeat(63) + 'b' }, { type: 'text', text: 'c' }])
    expect(waiting[1]).toBe(move)
  })

  it('keeps order, batches moves to one per frame, and never drops a down or an up', async () => {
    const posts: SimulatorInputEvent[][] = []
    let flush: (() => void) | undefined
    let release: (() => void) | undefined
    const sender = new InputSender(
      async events => {
        posts.push(events)
        await new Promise<void>(resolve => (release = resolve))
      },
      () => undefined,
      run => (flush = run),
    )
    sender.send({ type: 'touch', phase: 'down', x: 1, y: 1 })
    for (let index = 2; index < 10; index++) sender.send({ type: 'touch', phase: 'move', x: index, y: index })
    sender.send({ type: 'touch', phase: 'up', x: 9, y: 9 })
    sender.send({ type: 'key', key: 'return' })
    expect(posts).toEqual([[{ type: 'touch', phase: 'down', x: 1, y: 1 }]])
    release!()
    await Promise.resolve()
    await new Promise(resolve => setTimeout(resolve, 0))
    flush?.()
    expect(posts[1]).toEqual([
      { type: 'touch', phase: 'move', x: 9, y: 9 },
      { type: 'touch', phase: 'up', x: 9, y: 9 },
      { type: 'key', key: 'return' },
    ])
    release!()
  })

  it('reports a failed request and drops what waited', async () => {
    const failures: unknown[] = []
    const sender = new InputSender(
      async () => {
        throw new Error('no')
      },
      error => failures.push(error),
      run => run(),
    )
    sender.send({ type: 'button', button: 'home' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(failures).toHaveLength(1)
    expect(sender.waiting).toBe(0)
  })

  it('sends printable ASCII as text, refuses other characters out loud, and leaves shortcuts alone', () => {
    const input = (value: string, modifiers: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean }> = {}) =>
      deviceInput({ key: value, metaKey: false, ctrlKey: false, altKey: false, ...modifiers })
    expect(input('a')).toEqual({ type: 'text', text: 'a' })
    expect(input(' ')).toEqual({ type: 'text', text: ' ' })
    expect(input('@')).toEqual({ type: 'text', text: '@' })
    expect(input('Enter')).toEqual({ type: 'key', key: 'return' })
    expect(input('你')).toBe('refused')
    expect(input('é')).toBe('refused')
    expect(input('Process')).toBe('refused')
    expect(input('a', { metaKey: true })).toBeUndefined()
    expect(input('Shift')).toBeUndefined()
  })

  it('joins typed characters that wait into one text event', async () => {
    const posts: SimulatorInputEvent[][] = []
    let release: (() => void) | undefined
    const sender = new InputSender(
      async events => {
        posts.push(events.map(event => ({ ...event })))
        await new Promise<void>(resolve => (release = resolve))
      },
      () => undefined,
      run => run(),
    )
    sender.send({ type: 'text', text: 'a' })
    sender.send({ type: 'text', text: 'b' })
    sender.send({ type: 'text', text: 'c' })
    release!()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(posts).toEqual([[{ type: 'text', text: 'a' }], [{ type: 'text', text: 'bc' }]])
    release!()
  })

  it('sends only named keys, never printable characters or shortcuts', () => {
    const key = (value: string, modifiers: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean }> = {}) =>
      deviceKey({ key: value, metaKey: false, ctrlKey: false, altKey: false, ...modifiers })
    expect(['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].map(value => key(value))).toEqual([
      'return',
      'delete',
      'tab',
      'escape',
      'left',
      'right',
      'up',
      'down',
    ])
    expect(key('a')).toBeUndefined()
    expect(key(' ')).toBeUndefined()
    expect(key('你')).toBeUndefined()
    expect(key('Enter', { metaKey: true })).toBeUndefined()
  })

  it('reads the control answer defensively and gives the install command in the hover', () => {
    const view = parseControl({ control: { touch: { available: false, reason: 'idb-missing' }, keys: { available: true }, buttons: 'x' } })
    expect(view.touch).toEqual({ available: false, reason: 'idb-missing' })
    expect(view.keys).toEqual({ available: true })
    expect(view.buttons).toEqual({ available: false, reason: 'companion-failed' })
    expect(inputReason(view.touch)).toContain('brew install meta/fb/idb-companion')
    expect(inputReason({ available: true })).toBe('')
  })
})
