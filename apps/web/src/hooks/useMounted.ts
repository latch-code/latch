import { useEffect, useInsertionEffect, useRef, type RefObject } from 'react'

// A computer that leaves the stage keeps its page as it was, but `Activity` undoes every effect in it and runs them all
// again when it comes back. An insertion effect is left alone: it is undone only when its component is gone, on stage or off.

/** The effect behind `useMounted`: true from every mount on, false once the component is gone. */
export function markMounted(mounted: { current: boolean }): () => void {
  mounted.current = true
  return () => {
    mounted.current = false
  }
}

/**
 * Whether the component is still there when an answer arrives that it would act on. One that rests off stage is: what it
 * waits for settles behind the computer in front, instead of leaving it waiting when it comes back.
 */
export function useMounted(): RefObject<boolean> {
  const mounted = useRef(true)
  useInsertionEffect(() => markMounted(mounted), [])
  return mounted
}

/**
 * `useEffect` for what a rest off stage must not end or start again: a request on its way, the channel to a frame, what
 * begins anew with another session. It is undone when `deps` change or the component is gone; coming back with the same
 * `deps` changes nothing. Listeners, polls and timers that only serve what is on screen stay ordinary effects.
 */
export function useLasting(effect: () => void | (() => void), deps: readonly unknown[]): void {
  const mounted = useMounted()
  const held = useRef<{ deps: readonly unknown[]; undo: void | (() => void) } | null>(null)
  const running = useRef(false)
  const end = () => {
    const own = held.current
    held.current = null
    own?.undo?.()
  }
  // Gone while it rested: no other clean-up follows. An insertion effect may not set state, so it ends right after.
  useInsertionEffect(
    () => () => {
      if (!running.current) queueMicrotask(end)
    },
    [],
  )
  useEffect(() => {
    running.current = true
    const before = held.current
    if (!before || before.deps.some((item, index) => !Object.is(item, deps[index]))) {
      end()
      held.current = { deps, undo: effect() }
    }
    return () => {
      running.current = false
      if (!mounted.current) end()
    }
  }, deps)
}
