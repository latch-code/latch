import { useCallback, useLayoutEffect, useRef } from 'react'

// Separate scopes keep the permanent callback from also retaining the first render's captured data through
// the layout effect's closure. A suspended or abandoned render must not replace the committed function.
function useCommittedRef<T>(value: T) {
  const ref = useRef(value)
  useLayoutEffect(() => {
    ref.current = value
  })
  return ref
}

/** A callback with a stable identity that always runs the latest committed function, so memoized rows do not re-render. */
export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useCommittedRef(fn)
  return useCallback((...args: A) => ref.current(...args), [ref])
}
