import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { isLayoutMoving, watchLayoutMoving } from '@latch-code/ui'

/**
 * Whether an element's text is truncated or line-clamped, measured again whenever its box changes or `text` does: a
 * tooltip with the whole text is offered only then, so a name that fits says nothing twice.
 */
export function useClipped<T extends HTMLElement>(text: string): [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return undefined
    let deferred = false
    let settleFrame = 0
    const measure = () => setClipped(element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => {
      if (isLayoutMoving()) {
        deferred = true
        return
      }
      measure()
    })
    const unwatch = watchLayoutMoving(() => {
      if (!isLayoutMoving() && deferred) {
        deferred = false
        if (!settleFrame) {
          settleFrame = requestAnimationFrame(() => {
            settleFrame = 0
            measure()
          })
        }
      }
    })
    observer.observe(element)
    return () => {
      if (settleFrame) cancelAnimationFrame(settleFrame)
      unwatch()
      observer.disconnect()
    }
  }, [text])
  return [ref, clipped]
}
