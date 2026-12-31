import { type RefObject, useEffect } from 'react'
import { isLayoutMoving, isWidthDragging, watchLayoutMoving, watchSecureArrival } from './layoutMotion.ts'

/**
 * Keeps a scroller as wide as it is while a width handle is actively dragged (`:root[data-resizing='']`, packages/ui),
 * and marks `data-pane-moving` during any pane drag or slide transition so full-scroller alpha masks pause without
 * freezing the column out of alignment with its header and composer. Secure content is never held.
 */
export function useHeldWidth(scroller: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    let release: (() => void) | undefined
    const sync = () => {
      const held = scroller.current
      if (held) held.toggleAttribute('data-pane-moving', isLayoutMoving())
      if (!isWidthDragging()) {
        release?.()
        release = undefined
        return
      }
      if (release || !held || held.querySelector('[data-secure]')) return
      const width = held.getBoundingClientRect().width
      if (!width) return
      held.style.setProperty('--held-width', `${width}px`)
      held.dataset.holdWidth = ''
      let released = false
      const clear = () => {
        if (released) return
        released = true
        unwatchSecure()
        delete held.dataset.holdWidth
        held.style.removeProperty('--held-width')
        if (release === clear) release = undefined
      }
      const unwatchSecure = watchSecureArrival(held, clear)
      release = clear
    }
    const unwatch = watchLayoutMoving(sync)
    sync()
    return () => {
      unwatch()
      release?.()
      scroller.current?.removeAttribute('data-pane-moving')
    }
  }, [scroller])
}
