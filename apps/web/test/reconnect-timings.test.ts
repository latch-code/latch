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
