import { useState } from 'react'

/**
 * A fold that opens by itself when `wanted` turns true, and again each time `visit` changes (a link to something inside).
 * It never shuts by itself: turning off the last switch that opened it must not take the rest away from under the
 * pointer. A person can shut it, and it stays shut until something new asks. Lives with the page, never stored.
 */
export function useAutoFold(wanted: boolean, visit?: string) {
  const [state, setState] = useState({ open: wanted || visit !== undefined, wanted, visit })
  let open = state.open
  if (state.wanted !== wanted || state.visit !== visit) {
    if ((wanted && !state.wanted) || (visit !== undefined && visit !== state.visit)) open = true
    setState({ open, wanted, visit })
  }
  return [open, (next: boolean) => setState(current => ({ ...current, open: next }))] as const
}
