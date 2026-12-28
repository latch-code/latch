import { type RefObject, useEffect } from 'react'

/**
 * Keeps a scroller as wide as it is while a width handle is dragged (`:root[data-resizing]`, packages/ui). Its lines and
 * the tiles already drawn for it stay as they are, and the one reflow happens on release. The stylesheet places the held
 * box (`[data-hold-width]`, `--held-width`). Secure content is never held: the pane's edge must not cut it.
 */
export function useHeldWidth(scroller: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = document.documentElement
    let release: (() => void) | undefined
    const sync = () => {
      // An empty value is a handle that changes a width; one that changes a height says so.
      const dragging = root.dataset.resizing === ''
      if (!dragging) {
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
      release = () => {
        delete held.dataset.holdWidth
        held.style.removeProperty('--held-width')
      }
    }
    const observer = new MutationObserver(sync)
    observer.observe(root, { attributes: true, attributeFilter: ['data-resizing'] })
    sync()
    return () => {
      observer.disconnect()
      release?.()
    }
  }, [scroller])
}
