import type * as ChildProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { assistantText, fakeAgent, settled, systemText } from './helpers/fake-bridge.ts'

// A start the system refuses for want of a process, a file handle or memory, through the real driver.

/** What becomes of the next starts of the agent, in order; then it starts. */
const failures: Array<'thrown' | 'no-pipes' | 'event' | 'missing'> = []
/** The waits between two starts, which pass at once unless `held`. */
const waits: number[] = []
let held = false
let starts = 0

vi.mock('node:child_process', async original => {
  const real = await original<typeof ChildProcess>()
  const refused = (code: string) => Object.assign(new Error(`spawn agent ${code}`), { code })
  return {
    ...real,
    spawn: (command: string, args: string[], options: ChildProcess.SpawnOptionsWithoutStdio) => {
      if (!args.some(arg => arg.includes('fake-acp-agent'))) return real.spawn(command, args, options)
      starts++
      const next = failures.shift()
      if (next === 'thrown') throw refused('ENOMEM')
      if (next === undefined) return real.spawn(command, args, options)
      if (next !== 'no-pipes') {
        const child = real.spawn('/nowhere/agent', args, options)
        const emit = child.emit.bind(child)
        if (next === 'event')
          child.emit = (name: string, ...rest: unknown[]) => emit(name, ...(name === 'error' ? [refused('EAGAIN')] : rest))
        return child
      }
      // As Node returns a child it has no descriptors for.
      const child = new EventEmitter()
      process.nextTick(() => child.emit('error', refused('EMFILE')))
      return child
    },
  }
})
vi.mock('node:timers/promises', async original => {
  const real = await original<{ setTimeout: typeof import('node:timers/promises').setTimeout }>()
  return {
    ...real,
    setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal; ref?: boolean }) => {
      if (ms !== 1_000 && ms !== 3_000) return real.setTimeout(ms, value, options)
      waits.push(ms)
      return real.setTimeout(held ? 60_000 : 0, value, options)
    },
  }
})

beforeEach(() => {
  failures.length = 0
  waits.length = 0
  held = false
  starts = 0
})
afterEach(() => vi.restoreAllMocks())

it.each(['thrown', 'no-pipes', 'event'] as const)('starts again after one and after three seconds (%s), and the turn runs', async kind => {
  failures.push(kind, kind)
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'echo one')
  const detail = await settled(bridge, sessionId)
  expect([detail.summary.status, assistantText(detail)]).toEqual(['idle', 'echo: echo one'])
  expect([waits, starts]).toEqual([[1_000, 3_000], 3])
})

it('gives up after the third start, and starts once for any other failure', async () => {
  failures.push('event', 'event', 'event', 'missing')
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const short = await settled(bridge, await fixture.start(bridge, 'echo one'))
  expect(short.summary.status).toBe('failed')
  expect(systemText(short)).toContain('EAGAIN')
  expect([waits, starts]).toEqual([[1_000, 3_000], 3])
  const missing = await settled(bridge, await fixture.start(bridge, 'echo two'))
  expect(systemText(missing)).toContain('ENOENT')
  expect([waits.length, starts]).toEqual([2, 4])
})

it('ends the waiting when the turn is stopped, and when the Host closes', async () => {
  held = true
  failures.push('event', 'event')
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const stopped = await fixture.start(bridge, 'echo one')
  await vi.waitFor(() => expect(waits).toHaveLength(1))
  expect(await bridge.cancel(stopped)).toBe(true)
  expect((await bridge.detail(stopped)).summary.status).toBe('cancelled')
  await fixture.start(bridge, 'echo two')
  await vi.waitFor(() => expect(waits).toHaveLength(2))
  await bridge.close()
  expect(starts).toBe(2)
})
