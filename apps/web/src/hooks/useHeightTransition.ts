import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import { EASING, MOTION, motionAllowed, onStreamingLayer } from '@latch-code/ui'

/**
 * Animates an element's border-box height across a discrete expand or collapse toggle.
 * Call `prepare(opening)` inside the click handler before updating state; the commit's
 * `useLayoutEffect` measures the new natural height and runs a cancelable Web Animations
 * transition, leaving no inline styles behind once it finishes.
 */
export function useHeightTransition(ref: RefObject<HTMLElement | null>) {
  const pending = useRef<{ height: number; opening: boolean } | null>(null)
  const animation = useRef<Animation | null>(null)

  const clear = useCallback(() => {
    if (animation.current) {
      animation.current.onfinish = null
      animation.current.oncancel = null
      animation.current.cancel()
      animation.current = null
    }
    const element = ref.current
    if (element) {
      element.style.height = ''
      element.style.maxHeight = ''
      element.style.overflow = ''
      element.style.overflowY = ''
    }
  }, [ref])

  const prepare = useCallback(
    (opening: boolean) => {
      const element = ref.current
      if (!element || typeof element.animate !== 'function' || !motionAllowed() || onStreamingLayer(element)) {
        pending.current = null
        return
      }
      const height = element.getBoundingClientRect().height
      clear()
      pending.current = { height, opening }
    },
    [clear, ref],
  )

  useLayoutEffect(() => {
    const snap = pending.current
    pending.current = null
    const element = ref.current
    if (!snap || !element) return
    if (!snap.opening && element.scrollTop !== 0) element.scrollTop = 0
    const target = element.getBoundingClientRect().height
    if (Math.abs(target - snap.height) < 1) return
    if (getComputedStyle(element).overflowX === 'visible') element.style.overflow = 'clip'
    else element.style.overflowY = 'hidden'
    element.style.maxHeight = 'none'
    const current = element.animate([{ height: `${snap.height}px` }, { height: `${target}px` }], {
      duration: snap.opening ? MOTION.panel : MOTION.panelExit,
      easing: snap.opening ? EASING.panel : EASING.exit,
    })
    animation.current = current
    const done = () => {
      if (animation.current !== current) return
      animation.current = null
      element.style.height = ''
      element.style.maxHeight = ''
      element.style.overflow = ''
      element.style.overflowY = ''
    }
    current.onfinish = done
    current.oncancel = done
  })

  useLayoutEffect(() => clear, [clear])

  return prepare
}
