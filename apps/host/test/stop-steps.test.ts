import { afterEach, expect, it, vi } from 'vitest'
import { runStopSteps } from '../src/stop-steps.ts'

afterEach(() => {
  vi.useRealTimers()
})

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

it('settles only after a step past its time has finished, then runs again what it may have left', async () => {
  vi.useFakeTimers()
  const drivers = deferred()
  const events: string[] = []
  const lines: string[] = []
  let leased = true
  let settled = false
  const stopping = runStopSteps([
    {
      // The drivers stop after their time and record a last turn on the way out.
      run: async () => {
        await drivers.promise
        lines.push('turn')
        leased = false
        events.push('drivers closed')
      },
      timeoutMs: 1_000,
    },
    { run: () => events.push(`ledger ${lines.length}`), timeoutMs: 1_000, again: true },
    {
      run: () => {
        if (leased) throw new Error('plugin-in-use')
        events.push('registry closed')
      },
      timeoutMs: 1_000,
    },
    { run: () => events.push('audit closed'), timeoutMs: 1_000 },
  ]).then(() => {
    settled = true
  })
  await vi.advanceTimersByTimeAsync(1_000)
  // The steps after it still ran: the last records are written however long the drivers take.
  expect(events).toEqual(['ledger 0', 'audit closed'])
  await vi.advanceTimersByTimeAsync(60_000)
  expect(settled).toBe(false)
  drivers.resolve()
  await stopping
  // Its turn is written, the registry closes once the leases are back, and the audit is not closed twice.
  expect(events).toEqual(['ledger 0', 'audit closed', 'drivers closed', 'ledger 1', 'registry closed'])
})

it('rejects with what still failed: a step that keeps failing, and one past its time that then failed', async () => {
  vi.useFakeTimers()
  const drivers = deferred()
  const stuck = vi.fn(() => {
    throw new Error('stuck')
  })
  const stopping = runStopSteps([
    { run: () => drivers.promise, timeoutMs: 1_000 },
    { run: stuck, timeoutMs: 1_000 },
  ])
  const outcome = stopping.catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(1_000)
  drivers.reject(new Error('driver failed'))
  const error = (await outcome) as AggregateError
  expect(error).toBeInstanceOf(AggregateError)
  expect(error.errors.map(item => (item as Error).message).toSorted()).toEqual(['driver failed', 'stuck'])
  expect(stuck).toHaveBeenCalledTimes(2)
})

it('waits for a step in time without running anything again', async () => {
  const runs: string[] = []
  await runStopSteps([
    { run: async () => runs.push('drivers'), timeoutMs: 10_000 },
    { run: () => runs.push('ledger'), timeoutMs: 10_000, again: true },
    { run: () => runs.push('socket') },
  ])
  expect(runs).toEqual(['drivers', 'ledger', 'socket'])
})
