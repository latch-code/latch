import { useEffect, useRef } from 'react'
import { useStableCallback } from './useStableCallback.ts'

/** Calls `ended` when a run of the session in view ends. Going from a running session to an idle one is not that. */
export function useRunEnd(sessionId: string, active: boolean, ended: () => void): void {
  const seen = useRef({ sessionId, active })
  const run = useStableCallback(ended)
  useEffect(() => {
    const before = seen.current
    seen.current = { sessionId, active }
    if (before.sessionId === sessionId && before.active && !active) run()
  }, [sessionId, active, run])
}
