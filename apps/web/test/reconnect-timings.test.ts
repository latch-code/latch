import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.useRealTimers()
  vi.resetModules()
})

it('records each reconnect from the stream lost to open, synced and the transcript live, numbers only', async () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  const timings = await import('../src/core/reconnectTimings.ts')
  // A first open, with nothing lost before it, is not a reconnect.
  timings.noteStreamOpen()
  timings.noteSynced()
  expect(timings.reconnectLines()).toEqual([])
  timings.noteStreamLost()
  vi.advanceTimersByTime(400)
  // Lost again while recovering: the same reconnect, timed from the first loss.
  timings.noteStreamLost()
  vi.advanceTimersByTime(800)
  timings.noteStreamOpen()
  vi.advanceTimersByTime(150)
  timings.noteTranscriptLive()
  vi.advanceTimersByTime(50)
  timings.noteSynced()
  timings.noteStreamOpen()
  expect(timings.reconnectLines()).toEqual(['reconnect ms: open 1200, synced 1400, live 1350'])
  // A reconnect with no session open never has its transcript live; a session opened minutes later is not counted.
  timings.noteStreamLost()
  vi.advanceTimersByTime(100)
  timings.noteStreamOpen()
  timings.noteSynced()
  vi.advanceTimersByTime(300_000)
  timings.noteTranscriptLive()
  expect(timings.reconnectLines()).toEqual([
    'reconnect ms: open 1200, synced 1400, live 1350',
    'reconnect ms: open 100, synced 100, live -',
  ])
})

it('lets a new loss start after an unfinished reconnect expires and ignores offline HTTP reads', async () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  const timings = await import('../src/core/reconnectTimings.ts')
  timings.noteStreamLost(undefined, 'stall')
  vi.advanceTimersByTime(120_001)
  timings.noteStreamOpen()
  timings.noteSynced()
  timings.noteStreamLost(undefined, 'read-error')
  timings.noteTranscriptLive()
  timings.noteSynced()
  vi.advanceTimersByTime(50)
  timings.noteStreamOpen()
  vi.advanceTimersByTime(25)
  timings.noteSynced()
  expect(timings.reconnectLines()).toEqual([
    'reconnect ms: open -, synced -, live -, reason stall',
    'reconnect ms: open 50, synced 75, live -, reason read-error',
  ])
})

it('keeps each computer’s reconnects separate and reports the first failure without its Host ID', async () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  const timings = await import('../src/core/reconnectTimings.ts')
  const local = { hostId: null, own: true }
  const first = { hostId: 'a'.repeat(52), own: false }
  const second = { hostId: 'b'.repeat(52), own: false }
  timings.noteStreamLost(first, 'http', 503)
  vi.advanceTimersByTime(100)
  timings.noteStreamLost(second, 'eof')
  timings.noteStreamOpen(second)
  timings.noteStreamLost(first, 'connect-timeout')
  timings.noteStreamOpen(first)
  timings.noteSynced(first)
  timings.noteTranscriptLive(second)
  timings.noteStreamLost(local, 'connect-error')
  expect(timings.reconnectLines()).toEqual(['reconnect ms: open -, synced -, live -, reason connect-error'])
  expect(timings.reconnectLines(first)).toEqual(['reconnect ms: open 100, synced 100, live -, reason http, status 503'])
  expect(timings.reconnectLines(second)).toEqual(['reconnect ms: open 0, synced -, live 0, reason eof'])
})
