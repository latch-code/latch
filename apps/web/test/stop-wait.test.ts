// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useStopWait } from '../src/hooks/useStopWait.ts'

it('counts five seconds from the first sight of the stop, for that run only and across another session', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  let waited = false
  const Probe = ({ run }: { run?: string }) => {
    waited = useStopWait(run)
    return null
  }
  const root = createRoot(document.createElement('div'))
  const stops = (run?: string) => act(() => root.render(createElement(Probe, run === undefined ? {} : { run })))
  const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms))
  try {
    stops('s1:run-1')
    pass(3000)
    expect(waited).toBe(false)
    // Another session is opened and this one is opened again.
    stops()
    pass(1000)
    stops('s1:run-1')
    pass(999)
    expect(waited).toBe(false)
    pass(1)
    expect(waited).toBe(true)
    stops('s1:run-2')
    expect(waited).toBe(false)
    pass(5000)
    expect(waited).toBe(true)
  } finally {
    act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
