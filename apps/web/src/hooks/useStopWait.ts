import { useEffect, useRef, useState } from 'react'

const WAIT_MS = 5000

/**
 * Whether the run has been stopping for five seconds. `run` names it while it stops. The time counts from when the page
 * first saw that, also while another session is open; another run starts over.
 */
export function useStopWait(run: string | undefined): boolean {
  const since = useRef(new Map<string, number>())
  const [waited, setWaited] = useState<string>()
  useEffect(() => {
    if (run === undefined) return undefined
    const from = since.current.get(run) ?? Date.now()
    since.current.set(run, from)
    const timer = setTimeout(() => setWaited(run), Math.max(0, from + WAIT_MS - Date.now()))
    return () => clearTimeout(timer)
  }, [run])
  return run !== undefined && waited === run
}
