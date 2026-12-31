import { useEffect, type RefObject } from 'react'

/**
 * Where the pointer itself last moved to, for the whole page. Content that scrolls or shifts under a still pointer gives
 * the elements arriving there pointer enter events at that same spot: hover follows only the pointer's own movement.
 */
const last = { x: Number.NaN, y: Number.NaN }
let moving = false
const moves = new Set<() => void>()
let watching = false

/** Starts following the pointer: once per page, before the first enter it should judge. */
export function watchPointer(): void {
  if (watching || typeof window === 'undefined') return
  watching = true
  window.addEventListener(
    'pointermove',
    event => {
      if (event.pointerType === 'touch' || (event.clientX === last.x && event.clientY === last.y)) return
      last.x = event.clientX
      last.y = event.clientY
      moving = true
      queueMicrotask(() => {
        moving = false
      })
      for (const moved of [...moves]) moved()
    },
    { capture: true, passive: true },
  )
  window.addEventListener(
    'scroll',
    () => {
      moving = false
    },
    { capture: true, passive: true },
  )
}

/**
 * The event happened where the pointer last rested: content moved under it, the pointer did not. WebKit dispatches
 * `pointermove` on `window` synchronously before `pointerenter` at that new spot, while `moving` is still true.
 */
export function pointerStill(event: { clientX: number; clientY: number }): boolean {
  return !moving && Math.abs(event.clientX - last.x) < 1 && Math.abs(event.clientY - last.y) < 1
}

/** Calls `moved` on each movement of the pointer itself, before the page's own listeners; the result stops it. */
export function onPointerMoved(moved: () => void): () => void {
  watchPointer()
  moves.add(moved)
  return () => {
    moves.delete(moved)
  }
}

/**
 * A scrolling list whose rows keep no hover while they slide under a still pointer: `data-scrolling` on the list from
 * its scroll until the pointer itself moves, for the list's CSS to hold its rows' hover styles back.
 */
export function useScrollHover(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const element = ref.current
    if (!element) return undefined
    const scrolled = () => {
      element.dataset.scrolling = ''
    }
    const stop = onPointerMoved(() => {
      delete element.dataset.scrolling
    })
    element.addEventListener('scroll', scrolled, { passive: true })
    return () => {
      stop()
      element.removeEventListener('scroll', scrolled)
      delete element.dataset.scrolling
    }
  }, [ref])
}
