// Input to simulators through idb_companion: the hand-written messages against bytes the idb client itself sent to the
// real companion (fixtures/idb-companion.json), the companion's supervision and its private socket, and the shared
// path of the person's and an agent's input, against the test kit's stand-in companion. Nothing here runs idb.
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeIdbCompanion } from '@latch-code/testkit'
import { SimulatorControl } from '../src/simulator-control.ts'
import { IdbCompanion, locateIdbCompanion, removeStaleIdbDirs } from '../src/simulator-idb.ts'
import {
  GrpcReader,
  accessibilityJson,
  encodeHidEvent,
  formatAccessibilityTree,
  grpcFrame,
  screenPoints,
} from '../src/simulator-idb-wire.ts'

const UDID = '02FFBCE5-9E76-4A5F-935D-69BBC2B2C7E6'
const fixture = JSON.parse(await readFile(new URL('./fixtures/idb-companion.json', import.meta.url), 'utf8')) as {
  tap: { x: number; y: number; messages: string[] }
  key: { code: number; messages: string[] }
  shiftA: { codes: number[]; messages: string[] }
  home: { messages: string[] }
  describe: string
}
const hex = (buffer: Buffer) => buffer.toString('hex')

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'lt-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

describe('the hand-written messages', () => {
  it('are byte for byte what the idb client sends for a tap, a key, a shifted key and Home', () => {
    const { x, y } = fixture.tap
    expect([
      hex(grpcFrame(encodeHidEvent({ kind: 'touch', x, y, direction: 'down' }))),
      hex(grpcFrame(encodeHidEvent({ kind: 'touch', x, y, direction: 'up' }))),
    ]).toEqual(fixture.tap.messages)
    expect([
      hex(grpcFrame(encodeHidEvent({ kind: 'key', code: fixture.key.code, direction: 'down' }))),
      hex(grpcFrame(encodeHidEvent({ kind: 'key', code: fixture.key.code, direction: 'up' }))),
    ]).toEqual(fixture.key.messages)
    const [shift, a] = fixture.shiftA.codes as [number, number]
    expect(
      [
        { code: shift, direction: 'down' },
        { code: a, direction: 'down' },
        { code: a, direction: 'up' },
        { code: shift, direction: 'up' },
      ].map(({ code, direction }) => hex(grpcFrame(encodeHidEvent({ kind: 'key', code, direction: direction as 'down' | 'up' })))),
    ).toEqual(fixture.shiftA.messages)
    expect([
      hex(grpcFrame(encodeHidEvent({ kind: 'button', button: 'home', direction: 'down' }))),
      hex(grpcFrame(encodeHidEvent({ kind: 'button', button: 'home', direction: 'up' }))),
    ]).toEqual(fixture.home.messages)
    // A point at zero is left out, as proto3 does; a negative or endless one is refused.
    expect(hex(encodeHidEvent({ kind: 'touch', x: 0, y: 0, direction: 'down' }))).toBe('0a060a040a020a00')
    expect(() => encodeHidEvent({ kind: 'touch', x: Number.NaN, y: 1, direction: 'down' })).toThrow()
    expect(() => encodeHidEvent({ kind: 'key', code: -1, direction: 'down' })).toThrow()
  })

  it('read the screen in points from the companion’s own describe answer, and refuse compressed or oversize messages', () => {
    const [message] = new GrpcReader(256 * 1024).push(Buffer.from(fixture.describe, 'hex'))
    expect(screenPoints(message!)).toEqual({ width: 402, height: 874 })
    expect(screenPoints(Buffer.from([0xff, 0xff]))).toBeUndefined()
    expect(() => new GrpcReader(16).push(Buffer.from([1, 0, 0, 0, 1, 0]))).toThrow('Compressed')
    expect(() => new GrpcReader(16).push(Buffer.from([0, 0, 0, 1, 0]))).toThrow('too large')
    // Split anywhere, the same messages.
    const reader = new GrpcReader(1024)
    const whole = Buffer.from(fixture.tap.messages.join(''), 'hex')
    expect([...reader.push(whole.subarray(0, 7)), ...reader.push(whole.subarray(7))].map(hex)).toEqual(
      fixture.tap.messages.map(text => text.slice(10)),
    )
  })

  it('assembles a fragmented gRPC reply once, including split headers and empty payloads, and bounds its message count', () => {
    const reader = new GrpcReader(1024 * 1024, 2)
    const tree = Buffer.alloc(800_000, 0x61)
    const data = Buffer.concat([grpcFrame(Buffer.alloc(0)), grpcFrame(tree)])
    const messages = reader.push(data.subarray(0, 7))
    expect(reader.buffered).toBe(2)
    for (let at = 7; at < data.length; at += 127) {
      const chunk = Buffer.from(data.subarray(at, at + 127))
      messages.push(...reader.push(chunk))
      chunk.fill(0)
    }
    expect(reader.buffered).toBe(0)
    expect(messages).toHaveLength(2)
    expect(messages[0]).toHaveLength(0)
    expect(messages[1]!.equals(tree)).toBe(true)
    expect(() => reader.push(grpcFrame(Buffer.alloc(0)))).toThrow('Too many')
  })
})

describe('the companion', () => {
  it('runs on a private socket with a fixed argument list, never TCP, and takes nothing of the Host’s environment', async () => {
    const tempDir = await scratch()
    const fake = fakeIdbCompanion()
    process.env.FBSIMULATORCONTROL_LOG_HID_DETAILS = '1'
    cleanups.push(() => void delete process.env.FBSIMULATORCONTROL_LOG_HID_DETAILS)
    const companion = await IdbCompanion.start(UDID, { locate: fake.locate, spawn: fake.spawn, tempDir })
    const [start] = fake.starts
    expect(start!.args).toEqual([
      '--udid',
      UDID,
      '--grpc-domain-sock',
      'c.sock',
      '--only',
      'simulator',
      '--terminate-offline',
      'true',
      '--idle-shutdown-time',
      '120',
      '--log-level',
      'info',
      '--log-hid-details',
      'false',
    ])
    expect(start!.args).not.toContain('--grpc-port')
    expect(Object.keys(start!.env).sort()).toEqual(expect.arrayContaining(['PATH']))
    expect(Object.keys(start!.env).some(key => key.startsWith('FBSIMULATORCONTROL'))).toBe(false)
    expect(((await stat(start!.cwd)).mode & 0o777).toString(8)).toBe('700')
    expect(start!.cwd.startsWith(join(tempDir, 'latch-idb-'))).toBe(true)
    expect(await companion.describe()).toEqual({ width: 402, height: 874 })
    const hid = companion.hid()
    hid.write([
      { kind: 'touch', x: 10, y: 20, direction: 'down' },
      { kind: 'touch', x: 10, y: 20, direction: 'up' },
    ])
    await hid.end()
    expect(fake.events.map(({ kind, direction }) => `${kind}:${direction}`)).toEqual(['touch:down', 'touch:up'])
    await companion.close()
    expect(fake.signals).toEqual(['SIGTERM'])
    expect(fake.running()).toBe(0)
    expect(await readdir(tempDir)).toEqual([])
  })

  it('reports why it is unavailable, and leaves no directory behind', async () => {
    const tempDir = await scratch()
    await expect(IdbCompanion.start(UDID, { ...pick(fakeIdbCompanion({ installed: false })), tempDir })).rejects.toMatchObject({
      reason: 'idb-missing',
    })
    await expect(IdbCompanion.start(UDID, { ...pick(fakeIdbCompanion({ ready: false })), tempDir, readyMs: 100 })).rejects.toMatchObject({
      reason: 'companion-failed',
    })
    await expect(IdbCompanion.start('booted', { ...pick(fakeIdbCompanion()), tempDir })).rejects.toMatchObject({ status: 400 })
    // A directory whose socket path cannot fit a Unix socket's name.
    const deep = join(tempDir, 'x'.repeat(100))
    await mkdir(deep)
    await expect(IdbCompanion.start(UDID, { ...pick(fakeIdbCompanion()), tempDir: deep })).rejects.toMatchObject({ reason: 'socket-path' })
    expect(await readdir(deep)).toEqual([])
    expect((await readdir(tempDir)).filter(name => name.startsWith('latch-idb-'))).toEqual([])
  })

  it('a delivery the companion refuses is an error, never a success', async () => {
    const tempDir = await scratch()
    const companion = await IdbCompanion.start(UDID, { ...pick(fakeIdbCompanion({ status: 3 })), tempDir })
    cleanups.push(() => companion.close())
    const hid = companion.hid()
    hid.write([{ kind: 'key', code: 40, direction: 'down' }])
    await expect(hid.end()).rejects.toThrow('status 3')
  })

  it('is found only in Homebrew’s places, and only when it resolves into Homebrew’s Cellar', async () => {
    const dir = await scratch()
    const cellar = join(dir, 'Cellar')
    await mkdir(join(cellar, 'idb-companion', '1.7.8', 'bin'), { recursive: true })
    await mkdir(join(dir, 'bin'))
    const real = join(cellar, 'idb-companion', '1.7.8', 'bin', 'idb_companion')
    await writeFile(real, '', { mode: 0o755 })
    await symlink(real, join(dir, 'bin', 'idb_companion'))
    expect(await locateIdbCompanion([{ link: join(dir, 'bin', 'idb_companion'), cellar }])).toBe(await realpath(real))
    // Somewhere else, even executable and named the same (a project's node_modules/.bin): never.
    const elsewhere = join(dir, 'node_modules', '.bin')
    await mkdir(elsewhere, { recursive: true })
    await writeFile(join(elsewhere, 'idb_companion'), '', { mode: 0o755 })
    expect(await locateIdbCompanion([{ link: join(elsewhere, 'idb_companion'), cellar }])).toBeUndefined()
    await rm(join(dir, 'bin', 'idb_companion'))
    await symlink(join(elsewhere, 'idb_companion'), join(dir, 'bin', 'idb_companion'))
    expect(await locateIdbCompanion([{ link: join(dir, 'bin', 'idb_companion'), cellar }])).toBeUndefined()
    expect(await locateIdbCompanion([{ link: join(dir, 'missing'), cellar }])).toBeUndefined()
  })

  it.each(['grpc_port', 'grpc_swift_port'] as const)('kills a companion that reports TCP via %s, at once', async tcp => {
    const tempDir = await scratch()
    const fake = fakeIdbCompanion({ tcp })
    await expect(IdbCompanion.start(UDID, { ...pick(fake), tempDir })).rejects.toMatchObject({ reason: 'companion-failed' })
    expect(fake.signals[0]).toBe('SIGKILL')
    expect(await readdir(tempDir)).toEqual([])
  })

  it('connects to the local socket after diagnostics that mention support or reports', async () => {
    const tempDir = await scratch()
    const fake = fakeIdbCompanion({ startupOutput: ['Simulator support rep', 'ort\n', '{"report":"port status unknown"}\n'] })
    cleanups.push(() => fake.crash())
    const companion = await IdbCompanion.start(UDID, { ...pick(fake), tempDir, readyMs: 1000 })
    cleanups.push(() => companion.close())
    expect(await companion.describe()).toEqual({ width: 402, height: 874 })
    expect(fake.signals).toEqual([])
  })

  it('bounds what the companion may answer: a flood ends the stream, a silent describe is no answer', async () => {
    const tempDir = await scratch()
    const flood = await IdbCompanion.start(UDID, { ...pick(fakeIdbCompanion({ flood: true })), tempDir })
    cleanups.push(() => flood.close())
    const hid = flood.hid()
    hid.write([{ kind: 'key', code: 40, direction: 'down' }])
    await waitUntil(() => !hid.open)
    expect(() => hid.write([{ kind: 'key', code: 40, direction: 'up' }])).toThrow()
    await expect(hid.end()).rejects.toThrow()
    const silent = await IdbCompanion.start(UDID, { ...pick(fakeIdbCompanion({ silent: true })), tempDir })
    cleanups.push(() => silent.close())
    await expect(silent.describe(100)).rejects.toMatchObject({ reason: 'no-answer' })
  })

  it('leaves another Host’s live socket, and removes only stale private directories of this user', async () => {
    const dir = await scratch()
    await mkdir(join(dir, 'latch-idb-AAAAAA'))
    await mkdir(join(dir, 'latch-idb-BBBBBB'))
    await mkdir(join(dir, 'latch-idb-toolong1'))
    await mkdir(join(dir, 'other'))
    await symlink(join(dir, 'other'), join(dir, 'latch-idb-CCCCCC'))
    const server = createServer()
    await new Promise<void>(resolve => server.listen(join(dir, 'latch-idb-BBBBBB', 'c.sock'), resolve))
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    expect(await removeStaleIdbDirs(dir)).toEqual(['latch-idb-AAAAAA'])
    expect((await readdir(dir)).sort()).toEqual(['latch-idb-BBBBBB', 'latch-idb-CCCCCC', 'latch-idb-toolong1', 'other'])
  })
})

function pick(fake: ReturnType<typeof fakeIdbCompanion>) {
  return { locate: fake.locate, spawn: fake.spawn }
}

describe('one input path for the person and agents', () => {
  async function control(options: Parameters<typeof fakeIdbCompanion>[0] = {}) {
    const tempDir = await scratch()
    const fake = fakeIdbCompanion(options)
    let now = 1_000_000
    const service = new SimulatorControl({ idb: { ...pick(fake), tempDir }, now: () => now })
    cleanups.push(() => service.stop())
    return { service, fake, tempDir, advance: (ms: number) => (now += ms) }
  }

  it('starts the companion when the person takes control and probes it, and says text and two fingers are unavailable', async () => {
    const { service, fake } = await control()
    expect(service.holds(UDID, 'desk')).toBe(false)
    expect(await service.take(UDID, 'desk')).toEqual({
      touch: { available: true },
      keys: { available: true },
      buttons: { available: true },
      text: { available: false, reason: 'unsupported' },
      twoFingers: { available: false, reason: 'single-touch' },
    })
    expect(service.holds(UDID, 'desk')).toBe(true)
    await service.input(UDID, 'desk', [
      { type: 'touch', phase: 'down', x: 100, y: 200 },
      { type: 'touch', phase: 'move', x: 110, y: 210 },
      { type: 'touch', phase: 'up', x: 110, y: 210 },
      { type: 'key', key: 'return' },
      { type: 'button', button: 'home' },
    ])
    await waitUntil(() => fake.events.length === 7)
    expect(
      fake.events.map(event => ('x' in event ? `${event.direction}@${event.x},${event.y}` : `${event.kind}:${event.direction}`)),
    ).toEqual(['down@100,200', 'down@110,210', 'up@110,210', 'key:down', 'key:up', 'button:down', 'button:up'])
    expect(fake.starts).toHaveLength(1)
  })

  it('is unavailable, with the reason, when idb is not installed; input then fails instead of succeeding', async () => {
    const { service } = await control({ installed: false })
    expect((await service.take(UDID, 'desk')).touch).toEqual({ available: false, reason: 'idb-missing' })
    await expect(service.input(UDID, 'desk', [{ type: 'key', key: 'return' }])).rejects.toMatchObject({ status: 409 })
    await expect(service.tap(UDID, 10, 10)).rejects.toMatchObject({ code: 'simulator-input-unavailable' })
    expect(new SimulatorControl().viewOf(UDID).touch).toEqual({ available: false, reason: 'unsupported' })
  })

  it('refuses input before control, points off the screen, and more than the rate allows', async () => {
    const { service, fake } = await control()
    await expect(service.input(UDID, 'desk', [{ type: 'key', key: 'return' }])).rejects.toMatchObject({
      code: 'simulator-control-required',
    })
    await service.take(UDID, 'desk')
    await expect(service.input(UDID, 'desk', [{ type: 'touch', phase: 'down', x: 403, y: 875 }])).rejects.toMatchObject({ status: 400 })
    // Turned sideways, the screen is wider than tall.
    await service.input(UDID, 'desk', [
      { type: 'touch', phase: 'down', x: 870, y: 400 },
      { type: 'touch', phase: 'up', x: 870, y: 400 },
    ])
    let refused = 0
    for (let index = 0; index < 20 && refused === 0; index++)
      await service
        .input(
          UDID,
          'desk',
          Array.from({ length: 64 }, () => ({ type: 'touch' as const, phase: 'move' as const, x: 1, y: 1 })),
        )
        .catch(error => {
          refused++
          expect(error).toMatchObject({ status: 429 })
        })
    expect(refused).toBe(1)
    expect(fake.events.some(event => 'x' in event && event.x === 403)).toBe(false)
  })

  it('fails the person’s input once the companion stops reading and 64 KiB wait unread', async () => {
    const { service, advance } = await control({ stall: true })
    await service.take(UDID, 'desk')
    let failure: unknown
    await service.input(UDID, 'desk', [{ type: 'touch', phase: 'down', x: 1, y: 1 }])
    // Past HTTP/2's own 64 KiB window, then 64 KiB more waiting unread.
    for (let round = 0; round < 400 && !failure; round++)
      await service
        .input(
          UDID,
          'desk',
          Array.from({ length: 64 }, (_, index) => ({ type: 'touch' as const, phase: 'move' as const, x: 1 + (index % 50), y: 1 + round })),
        )
        .catch((error: unknown) => (failure = error))
        .finally(() => advance(1000))
    expect(failure).toMatchObject({ code: 'simulator-input-failed' })
  })

  it('types printable ASCII only on the English (US) keyboard, and refuses anything else whole', async () => {
    const tempDir = await scratch()
    const fake = fakeIdbCompanion()
    let keyboard: string | undefined = 'en_US@sw=QWERTY;hw=Automatic'
    const service = new SimulatorControl({ idb: { ...pick(fake), tempDir }, keyboard: async () => keyboard })
    cleanups.push(() => service.stop())
    expect((await service.take(UDID, 'desk')).text).toEqual({ available: true })
    await service.typeText(UDID, 'Hi 1!')
    const codes = () =>
      fake.events
        .filter(event => event.kind === 'key')
        .map(event => `${(event as { code: number }).code}${event.direction === 'down' ? '+' : '-'}`)
    // H is Shift+h; space is 44; ! is Shift+1.
    expect(codes()).toEqual(['225+', '11+', '11-', '225-', '12+', '12-', '44+', '44-', '30+', '30-', '225+', '30+', '30-', '225-'])
    const before = fake.events.length
    await expect(service.typeText(UDID, 'hi 你好')).rejects.toMatchObject({ code: 'simulator-text-unsupported' })
    keyboard = 'zh_Hans-Pinyin@sw=Pinyin-Simplified;hw=Automatic'
    await expect(service.typeText(UDID, 'hello')).rejects.toMatchObject({
      code: 'simulator-text-unavailable',
      message: expect.stringContaining('zh_Hans-Pinyin'),
    })
    keyboard = 'fr_FR@sw=AZERTY;hw=Automatic'
    await expect(service.typeText(UDID, 'a')).rejects.toMatchObject({ code: 'simulator-text-unavailable' })
    keyboard = undefined
    await expect(service.typeText(UDID, 'a')).rejects.toMatchObject({ code: 'simulator-text-unavailable' })
    // The person's text, the same way; nothing at all was typed for the refusals.
    await expect(service.input(UDID, 'desk', [{ type: 'text', text: 'x' }])).rejects.toMatchObject({ code: 'simulator-text-unavailable' })
    expect(fake.events.length).toBe(before)
    keyboard = 'en_US@sw=QWERTY'
    await new Promise(resolve => setTimeout(resolve, 1_100))
    await service.input(UDID, 'desk', [{ type: 'text', text: 'ok' }])
    await waitUntil(() => fake.events.length === before + 4)
    expect(new SimulatorControl({ idb: pick(fake) }).viewOf(UDID).text.available).toBe(false)
  })

  it('lets the person win: their press stops an agent’s long press and goes ahead of every agent waiting', async () => {
    const { service, fake } = await control()
    await service.take(UDID, 'desk')
    const owners: string[] = []
    cleanups.push(service.watchOwner(UDID, 'desk', owner => owners.push(owner)))
    const started = Date.now()
    const agents = [1, 2, 3].map(index =>
      service.tap(UDID, index * 10, index * 10, 5000).then(
        () => 'done',
        error => error.code,
      ),
    )
    await waitUntil(() => fake.events.some(event => event.kind === 'touch' && event.direction === 'down'))
    expect(owners.at(-1)).toBe('agent')
    await service.input(UDID, 'desk', [{ type: 'touch', phase: 'down', x: 200, y: 200 }])
    expect(owners.at(-1)).toBe('you')
    await service.input(UDID, 'desk', [{ type: 'touch', phase: 'up', x: 200, y: 200 }])
    await waitUntil(() => fake.events.some(event => 'x' in event && event.x === 200 && event.direction === 'up'))
    // Within one gesture's time, not after three five-second presses.
    expect(Date.now() - started).toBeLessThan(2000)
    const firstAgentDown = fake.events.findIndex(event => event.kind === 'touch' && event.direction === 'down')
    const personDown = fake.events.findIndex(event => 'x' in event && event.x === 200 && event.direction === 'down')
    expect(personDown).toBeGreaterThan(firstAgentDown)
    // The agent that was pressing answers that its input did not go through.
    const outcomes = await Promise.all(agents)
    expect(outcomes).toContain('simulator-input-failed')
    expect(owners.at(-1)).toBe('you')
  }, 30_000)

  it('yields to a person while the Agent is waiting for the companion’s status', async () => {
    const { service, fake } = await control({ hang: true })
    await service.take(UDID, 'desk')
    const pressed = service.key(UDID, 'return').catch(error => error)
    await waitUntil(() => fake.events.length === 2)
    expect(service.ownerOf(UDID, 'desk')).toBe('agent')
    const started = Date.now()
    expect(await service.input(UDID, 'desk', [{ type: 'touch', phase: 'down', x: 12, y: 20 }])).toEqual({
      written: 1,
      touchIndex: 0,
    })
    expect(await pressed).toMatchObject({ code: 'simulator-input-failed' })
    expect(Date.now() - started).toBeLessThan(2000)
    expect(service.ownerOf(UDID, 'desk')).toBe('you')
    await waitUntil(() => fake.events.length === 3)
  })

  it('stops an agent’s gesture when its turn is cancelled', async () => {
    const { service, fake } = await control({ hang: true })
    const stop = new AbortController()
    const tap = service.tap(UDID, 10, 10, 0, stop.signal)
    await waitUntil(() => fake.events.length === 2)
    expect(service.ownerOf(UDID, 'desk')).toBe('agent')
    const started = Date.now()
    stop.abort()
    expect(service.ownerOf(UDID, 'desk')).toBe('agent')
    await expect(tap).rejects.toMatchObject({ code: 'cancelled' })
    expect(service.ownerOf(UDID, 'desk')).toBe('none')
    await waitUntil(() => fake.openHid() === 0)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('removes a cancelled Agent from the queue without waiting for the person to lift or taking the device', async () => {
    const { service, fake } = await control()
    await service.take(UDID, 'desk')
    await service.input(UDID, 'desk', [{ type: 'touch', phase: 'down', x: 50, y: 50 }])
    const owners: string[] = []
    cleanups.push(service.watchOwner(UDID, 'desk', owner => owners.push(owner)))
    const turn = new AbortController()
    const tap = expect(service.tap(UDID, 100, 100, 0, turn.signal)).rejects.toMatchObject({ code: 'cancelled' })
    // The companion is already ready. Drain its promise callbacks to reach the gesture queue.
    await nextTurn()
    turn.abort()
    await tap
    await service.input(UDID, 'desk', [{ type: 'touch', phase: 'up', x: 50, y: 50 }])
    expect(owners).toEqual(['you'])
    await service.tap(UDID, 200, 200)
    expect(fake.events.map(event => 'x' in event && event.x)).toEqual([50, 50, 200, 200])
  })

  it('discards active and queued Agent input on rotation and accepts fresh coordinates afterwards', async () => {
    const { service, fake } = await control()
    const pressing = expect(service.tap(UDID, 10, 20, 5000)).rejects.toMatchObject({ code: 'simulator-input-failed' })
    await waitUntil(() => fake.events.length === 1)
    const next = expect(service.tap(UDID, 80, 90)).rejects.toMatchObject({ code: 'simulator-input-failed' })
    await nextTurn()
    service.displayChanged(UDID)
    await Promise.all([pressing, next])
    await waitUntil(() => fake.openHid() === 0)
    await service.tap(UDID, 600, 200)
    expect(fake.events.map(event => 'x' in event && event.x)).toEqual([10, 600, 600])
  })

  it('serialises gestures: an agent’s tap waits for the person’s finger to lift, and nobody is locked out', async () => {
    const { service, fake } = await control()
    await service.take(UDID, 'desk')
    await service.input(UDID, 'desk', [{ type: 'touch', phase: 'down', x: 50, y: 50 }])
    let tapped = false
    const tap = service.tap(UDID, 300, 300).then(() => (tapped = true))
    await nextTurn()
    expect(tapped).toBe(false)
    await service.input(UDID, 'desk', [{ type: 'touch', phase: 'up', x: 60, y: 60 }])
    await tap
    expect(fake.events.map(event => ('x' in event ? `${event.direction}@${event.x}` : event.kind))).toEqual([
      'down@50',
      'up@60',
      'down@300',
      'up@300',
    ])
  })

  it('answers an agent only once the companion confirmed delivery, and an error when it did not', async () => {
    const good = await control()
    await good.service.swipe(UDID, { x: 100, y: 600 }, { x: 100, y: 300 }, 100)
    const touches = good.fake.events.filter(event => event.kind === 'touch')
    expect(touches.at(0)).toMatchObject({ direction: 'down', x: 100, y: 600 })
    expect(touches.at(-1)).toMatchObject({ direction: 'up', x: 100, y: 300 })
    expect(touches.length).toBeGreaterThan(4)
    await good.service.key(UDID, 'delete')
    await good.service.button(UDID, 'lock')
    const silent = await control({ hang: true })
    const pending = silent.service.key(UDID, 'return')
    const refused = expect(pending).rejects.toMatchObject({ code: 'simulator-input-failed' })
    await waitUntil(() => silent.fake.events.length === 2)
    expect(silent.service.ownerOf(UDID, 'desk')).toBe('agent')
    await refused
    expect(silent.service.ownerOf(UDID, 'desk')).toBe('none')
    // The device is not left held: the next call is not kept waiting behind it.
    await expect(silent.service.key(UDID, 'return')).rejects.toMatchObject({ code: 'simulator-input-failed' })
    const bad = await control({ status: 13 })
    await expect(bad.service.tap(UDID, 1, 1)).rejects.toMatchObject({ code: 'simulator-input-failed' })
    await expect(bad.service.tap(UDID, 9_999, 1)).rejects.toMatchObject({ status: 400 })
  }, 30_000)

  it('never ends a companion that is still starting for someone', async () => {
    const { service, advance } = await control()
    const taking = service.take(UDID, 'desk')
    advance(61_000)
    await service.sweep()
    expect((await taking).touch).toEqual({ available: true })
  })

  it.each(['release', 'Host stop'])('cleans the only pending take and its directory on %s', async action => {
    const { service, fake, tempDir } = await control({ ready: false })
    const taking = expect(service.take(UDID, 'desk')).rejects.toMatchObject({ code: 'simulator-control-required' })
    await waitUntil(() => fake.running() === 1)
    if (action === 'release') await service.release(UDID, 'desk')
    else await service.stop()
    await taking
    expect(service.holds(UDID, 'desk')).toBe(false)
    expect(fake.running()).toBe(0)
    expect(fake.signals).toContain('SIGTERM')
    expect(await readdir(tempDir)).toEqual([])
  })

  it('shares startup with a second holder and an agent, and drops a take released during audit', async () => {
    const tempDir = await scratch()
    const fake = fakeIdbCompanion()
    let ready!: (binary: string) => void
    const promise = new Promise<string>(resolve => (ready = resolve))
    const service = new SimulatorControl({ idb: { ...pick(fake), locate: () => promise, tempDir } })
    cleanups.push(() => service.stop())
    const first = expect(service.take(UDID, 'first')).rejects.toMatchObject({ code: 'simulator-control-required' })
    const second = service.take(UDID, 'second')
    const agent = service.tap(UDID, 31, 47)
    try {
      await service.release(UDID, 'first')
    } finally {
      ready((await fake.locate())!)
    }
    await first
    expect((await second).touch).toEqual({ available: true })
    await agent
    expect(fake.starts).toHaveLength(1)
    expect(fake.events).toHaveLength(2)
    expect(service.holds(UDID, 'first')).toBe(false)
    expect(service.holds(UDID, 'second')).toBe(true)
    await service.release(UDID, 'second')
    expect(fake.running()).toBe(0)
    expect(await readdir(tempDir)).toEqual([])

    let audited!: () => void
    const audit = new Promise<void>(resolve => (audited = resolve))
    const delayed = expect(service.take(UDID, 'first', undefined, () => audit)).rejects.toMatchObject({
      code: 'simulator-control-required',
    })
    try {
      await service.release(UDID, 'first')
    } finally {
      audited()
    }
    await delayed
    expect(fake.starts).toHaveLength(1)
    expect(await readdir(tempDir)).toEqual([])
  })

  it('lifts a finger left down and ends the companion on release, device shutdown and Host stop', async () => {
    const { service, fake, tempDir } = await control()
    await service.take(UDID, 'desk')
    await service.input(UDID, 'desk', [{ type: 'touch', phase: 'down', x: 5, y: 5 }])
    await service.release(UDID, 'desk')
    await waitUntil(() => fake.running() === 0)
    expect(fake.events.at(-1)).toMatchObject({ kind: 'touch', direction: 'up' })
    expect(service.holds(UDID, 'desk')).toBe(false)

    await service.take(UDID, 'desk')
    expect(fake.running()).toBe(1)
    service.deviceEnded(UDID)
    await waitUntil(() => fake.running() === 0)

    await service.take(UDID, 'desk')
    await service.stop()
    expect(fake.running()).toBe(0)
    expect((await readdir(tempDir)).filter(name => name.startsWith('latch-idb-'))).toEqual([])
    expect((await service.take(UDID, 'desk')).touch).toEqual({ available: false, reason: 'unsupported' })
  })

  it('lifts a finger left without events, and lets a person’s control lapse after two minutes without input', async () => {
    const { service, fake, advance } = await control()
    await service.take(UDID, 'desk')
    await service.input(UDID, 'desk', [{ type: 'touch', phase: 'down', x: 5, y: 5 }])
    advance(11_000)
    await service.sweep()
    await waitUntil(() => fake.events.at(-1)?.direction === 'up')
    // The device is free again: an agent's tap does not wait.
    await service.tap(UDID, 20, 20)
    expect(service.holds(UDID, 'desk')).toBe(true)
    advance(121_000)
    await service.sweep()
    expect(service.holds(UDID, 'desk')).toBe(false)
    await expect(service.input(UDID, 'desk', [{ type: 'key', key: 'return' }])).rejects.toMatchObject({
      code: 'simulator-control-required',
    })
  })

  it('opens a new stream when the companion ended the person’s (as a rotation does), and delivers on it', async () => {
    const { service, fake } = await control({ cut: true })
    await service.take(UDID, 'desk')
    await service.input(UDID, 'desk', [{ type: 'button', button: 'home' }])
    await new Promise(resolve => setTimeout(resolve, 50))
    await service.input(UDID, 'desk', [{ type: 'key', key: 'return' }])
    await waitUntil(() => fake.events.some(event => event.kind === 'key'))
  })

  it('drops the person’s stream when the display changes, and opens a new one with the next input', async () => {
    const { service, fake } = await control()
    await service.take(UDID, 'desk')
    await service.input(UDID, 'desk', [{ type: 'touch', phase: 'down', x: 5, y: 5 }])
    service.displayChanged(UDID)
    // The finger is forgotten with the old stream: an agent is not kept waiting for it.
    await service.tap(UDID, 20, 20)
    await service.input(UDID, 'desk', [{ type: 'key', key: 'return' }])
    await waitUntil(() => fake.events.some(event => event.kind === 'key'))
  })

  it('says so when the companion stops under the person', async () => {
    const { service, fake } = await control()
    await service.take(UDID, 'desk')
    fake.crash()
    await waitUntil(() => fake.running() === 0)
    await new Promise(resolve => setTimeout(resolve, 20))
    await expect(service.input(UDID, 'desk', [{ type: 'key', key: 'return' }])).rejects.toMatchObject({
      code: 'simulator-input-unavailable',
    })
    // Taking control again starts a new one.
    expect((await service.take(UDID, 'desk')).touch.available).toBe(true)
  })

  it('reads accessibility_info over the private socket with exact tap coordinates, redacts secure values, and keeps HID untouched', async () => {
    const sampleTree = [
      {
        type: 'Application',
        AXLabel: 'DemoApp',
        frame: { x: 0, y: 0, width: 402, height: 874 },
        enabled: true,
      },
      {
        type: 'Button',
        AXLabel: 'Submit\u202eNow',
        AXUniqueId: 'submit-btn',
        frame: { x: 100, y: 200, width: 200, height: 44 },
        enabled: true,
      },
      {
        type: 'SecureTextField',
        AXLabel: 'Password',
        AXValue: 'super-secret-password',
        frame: { x: 20, y: 120, width: 360, height: 40 },
        enabled: true,
      },
      {
        type: 'StaticText',
        AXLabel: 'Status',
        AXValue: 'Ready',
        frame: { x: 20, y: 80, width: 100, height: 20 },
        enabled: false,
      },
    ]
    // Unit-level protobuf + tree formatting checks.
    const raw = JSON.stringify(sampleTree)
    const body = Buffer.from(raw, 'utf8')
    const lenVarint: number[] = []
    for (let rest = body.length; ;) {
      if (rest < 0x80) {
        lenVarint.push(rest)
        break
      }
      lenVarint.push((rest & 0x7f) | 0x80)
      rest >>>= 7
    }
    const proto = Buffer.concat([Buffer.from([0x0a, ...lenVarint]), body])
    expect(accessibilityJson(proto)).toBe(raw)
    const formatted = formatAccessibilityTree(raw)
    expect(formatted).toContain('Button "Submit Now" id="submit-btn" tap=(200, 222) [200×44]')
    expect(formatted).toContain('SecureTextField "Password" (secure, value hidden)')
    expect(formatted).not.toContain('super-secret-password')
    expect(formatted).toContain('StaticText "Status" value="Ready" disabled tap=(70, 90) [100×20]')
    // Truncates safely when the tree exceeds maxChars (minimum floor is 1000 chars).
    const bigTree = Array.from({ length: 40 }, (_, i) => ({
      type: 'Button',
      AXLabel: `Action Button Number ${i}`,
      AXUniqueId: `btn-${i}`,
      frame: { x: 10, y: i * 44, width: 300, height: 40 },
      enabled: true,
    }))
    const truncated = formatAccessibilityTree(JSON.stringify(bigTree), { maxChars: 1000 })
    expect(truncated.length).toBeLessThanOrEqual(1000)
    expect(truncated).toContain('截断')

    // End-to-end through SimulatorControl over the fake companion socket while the person holds HID control.
    const { service, fake } = await control({ accessibility: sampleTree })
    await service.take(UDID, 'desk')
    const tree = await service.accessibilityTree(UDID, { interactive: true })
    expect(tree).toContain('Button "Submit Now" id="submit-btn" tap=(200, 222) [200×44]')
    expect(tree).toContain('SecureTextField "Password"')
    expect(tree).not.toContain('super-secret-password')
    expect(tree).not.toContain('StaticText "Status"')
    // Reading the UI tree never steals the person's control or writes HID events.
    expect(service.holds(UDID, 'desk')).toBe(true)
    expect(fake.events).toEqual([])
  })

  it('suggests only centers accepted by HID in portrait or landscape, even for a non-fullscreen app', async () => {
    const button = (AXLabel: string, x: number, y: number) => ({ type: 'Button', AXLabel, frame: { x, y, width: 20, height: 20 } })
    const { service } = await control({
      accessibility: [
        { type: 'Application', frame: { x: 500, y: 0, width: 300, height: 402 } },
        button('portrait', 10, 600),
        button('landscape', 600, 10),
        button('left', -50, 10),
        button('below', 400, 400),
        button('right', 880, 10),
      ],
    })
    const tree = await service.accessibilityTree(UDID, { interactive: true })
    expect(tree.match(/tap=\([^)]+\)/gu)).toEqual(['tap=(20, 610)', 'tap=(610, 20)'])
    expect(tree).toContain('"below" (center outside screen)')
  })

  it('reports invalid accessibility data as a failed read, and bounds nesting even in filtered trees', async () => {
    const { service } = await control({ accessibility: '{"invalid":' })
    await expect(service.accessibilityTree(UDID)).rejects.toMatchObject({ code: 'simulator-tree-unavailable' })
    const deep = '['.repeat(10_000) + ']'.repeat(10_000)
    expect(formatAccessibilityTree(deep, { interactive: true })).toContain('截断')
  })

  it('pre-warms idb_companion in the background without grabbing ownership and cleans up on deviceEnded', async () => {
    const { service, fake } = await control({
      accessibility: [{ type: 'Button', AXLabel: 'Go', frame: { x: 0, y: 0, width: 100, height: 40 }, enabled: true }],
    })
    service.warm(UDID, { accessibility: true })
    await waitUntil(() => fake.starts.length === 1)
    expect(service.ownerOf(UDID, 'desk')).toBe('none')
    // Follow-up accessibilityTree reuses the already-warmed companion without spawning a second process.
    const tree = await service.accessibilityTree(UDID)
    expect(tree).toContain('Button "Go"')
    expect(fake.starts).toHaveLength(1)
    service.deviceEnded(UDID)
    await waitUntil(() => fake.running() === 0)
  })
})

async function waitUntil(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !done(); attempt++) await new Promise(resolve => setTimeout(resolve, 10))
  expect(done()).toBe(true)
}
