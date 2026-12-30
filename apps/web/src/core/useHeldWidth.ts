import { type RefObject, useEffect } from 'react'
import { isWidthResizing, watchLayoutMoving, watchSecureArrival } from './layoutMotion.ts'

/**
 * Keeps a scroller as wide as it is while a width handle is dragged (`:root[data-resizing]`, packages/ui) or a pane
 * slides open/shut (`beginPaneTransition`). Its lines and the tiles already drawn for it stay as they are, and the one
 * reflow happens on release/settle. The stylesheet places the held box (`[data-hold-width]`, `--held-width`). Secure
 * content is never held: the pane's edge must not cut it.
 */
export function useHeldWidth(scroller: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    let release: (() => void) | undefined
    const sync = () => {
      if (!isWidthResizing()) {
        release?.()
        release = undefined
        return
      }
      const held = scroller.current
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
    }
  }, [scroller])
}
