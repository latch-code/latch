import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import { EASING, MOTION, motionAllowed, onStreamingLayer } from '@latch-code/ui'

interface PendingTransition {
  height: number
  opening: boolean
  hadVerticalScroll: boolean
  scrollers: Array<{ element: HTMLElement; top: number }>
}

const scrollsVertically = (style: CSSStyleDeclaration) => style.overflowY === 'auto' || style.overflowY === 'scroll'
const anchorLocks = new WeakMap<HTMLElement, { count: number; prev: string }>()

function lockScrollAnchor(element: HTMLElement): () => void {
  const existing = anchorLocks.get(element)
  if (existing) {
    existing.count++
  } else {
    anchorLocks.set(element, { count: 1, prev: element.style.overflowAnchor })
    element.style.overflowAnchor = 'none'
  }
  let released = false
  return () => {
    if (released) return
    released = true
    const state = anchorLocks.get(element)
    if (!state) return
    state.count--
    if (state.count <= 0) {
      anchorLocks.delete(element)
      element.style.overflowAnchor = state.prev
    }
  }
}

/**
 * Animates an element's border-box height across a discrete expand or collapse toggle.
 * Call `prepare(opening)` inside the click handler before updating state; the commit's
 * `useLayoutEffect` measures the new natural height and runs a cancelable Web Animations
 * transition, leaving no inline styles behind once it finishes.
 */
export function useHeightTransition(ref: RefObject<HTMLElement | null>) {
  const pending = useRef<PendingTransition | null>(null)
  const animation = useRef<Animation | null>(null)
  const restoreStyle = useRef<(() => void) | null>(null)

  const clear = useCallback(() => {
    if (animation.current) {
      animation.current.onfinish = null
      animation.current.oncancel = null
      animation.current.cancel()
      animation.current = null
    }
    if (restoreStyle.current) {
      restoreStyle.current()
      restoreStyle.current = null
    }
  }, [])

  const prepare = useCallback(
    (opening: boolean) => {
      const element = ref.current
      if (!element || typeof element.animate !== 'function' || !motionAllowed() || onStreamingLayer(element)) {
        pending.current = null
        return
      }
      const height = element.getBoundingClientRect().height
      const scrollers: Array<{ element: HTMLElement; top: number }> = []
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (scrollsVertically(getComputedStyle(parent)) || parent.scrollTop !== 0) {
          scrollers.push({ element: parent, top: parent.scrollTop })
        }
      }
      clear()
      const hadVerticalScroll = scrollsVertically(getComputedStyle(element)) && element.scrollHeight > height + 1
      pending.current = { height, opening, hadVerticalScroll, scrollers }
    },
    [clear, ref],
  )

  useLayoutEffect(() => {
    const snap = pending.current
    pending.current = null
    const element = ref.current
    if (!snap || !element) return
    // Suppress native scroll anchoring across target measurement and animation frames while leaving wheel scrolling untouched outside transitions.
    const unlockAnchors = snap.scrollers.map(scroller => lockScrollAnchor(scroller.element))
    const releaseAnchors = () => {
      for (const unlock of unlockAnchors) unlock()
    }
    const target = element.getBoundingClientRect().height
    if (Math.abs(target - snap.height) < 1) {
      if (!snap.opening && element.scrollTop !== 0) element.scrollTop = 0
      releaseAnchors()
      return
    }
    const style = getComputedStyle(element)
    const prevHeight = element.style.height
    const prevMaxHeight = element.style.maxHeight
    const prevOverflow = element.style.overflow
    const prevOverflowY = element.style.overflowY
    // Keep vertical scrolling untouched when both endpoints overflow vertically so the scrollbar never blinks or rewraps lines.
    const keepVerticalScroll =
      snap.hadVerticalScroll && scrollsVertically(style) && element.scrollHeight > Math.max(snap.height, target) + 1
    if (!keepVerticalScroll) {
      if (style.overflowX === 'visible') element.style.overflow = 'clip'
      else element.style.overflowY = 'hidden'
    }
    element.style.maxHeight = 'none'
    element.style.height = `${snap.height}px`
    if (!snap.opening && element.scrollTop !== 0) element.scrollTop = 0
    const current = element.animate([{ height: `${snap.height}px` }, { height: `${target}px` }], {
      duration: snap.opening ? MOTION.panel : MOTION.panelExit,
      easing: snap.opening ? EASING.panel : EASING.exit,
    })
    element.style.height = prevHeight
    // Measuring the collapsed target height can clamp ancestor scrollers before the animation holds the start height.
    for (const scroller of snap.scrollers) {
      if (scroller.element.isConnected && scroller.element.scrollTop !== scroller.top) {
        scroller.element.scrollTop = scroller.top
      }
    }
    const restore = () => {
      element.style.height = prevHeight
      element.style.maxHeight = prevMaxHeight
      if (!keepVerticalScroll) {
        element.style.overflow = prevOverflow
        element.style.overflowY = prevOverflowY
      }
      releaseAnchors()
    }
    animation.current = current
    restoreStyle.current = restore
    const done = () => {
      if (animation.current !== current) return
      animation.current = null
      restoreStyle.current = null
      restore()
    }
    current.onfinish = done
    current.oncancel = done
  })

  useLayoutEffect(() => clear, [clear])

  return prepare
}
