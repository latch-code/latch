const LAYOUT_MOTION_KEY = Symbol.for('latch.layoutMotion')
const LAYOUT_MOTION_EVENT = 'latch:layout-motion'

interface LayoutMotionState {
  transitions: number
  widthTransitions: number
  dragging?: 'width' | 'height' | null
}

declare global {
  interface Document {
    [LAYOUT_MOTION_KEY]?: LayoutMotionState
  }
}

const listeners = new Set<() => void>()
let observer: MutationObserver | undefined
let lastMoving = false
let lastWidthMoving = false

function readMotion(): { moving: boolean; widthMoving: boolean } {
  if (typeof document === 'undefined') return { moving: false, widthMoving: false }
  const value = document.documentElement.dataset.resizing
  const state = document[LAYOUT_MOTION_KEY]
  return {
    moving: Boolean(state?.dragging) || value !== undefined || (state?.transitions ?? 0) > 0,
    widthMoving: state?.dragging === 'width' || value === '' || (state?.widthTransitions ?? 0) > 0,
  }
}

function notify(): void {
  const next = readMotion()
  if (next.moving === lastMoving && next.widthMoving === lastWidthMoving) return
  lastMoving = next.moving
  lastWidthMoving = next.widthMoving
  for (const listener of [...listeners]) listener()
}

/** True while a horizontal width drag or width-changing pane transition is active. */
export function isWidthResizing(): boolean {
  return readMotion().widthMoving
}

/** Subscribes to pane drag and pane transition start/end without importing UI components into core. */
export function watchLayoutMoving(listener: () => void): () => void {
  if (listeners.size === 0 && typeof document !== 'undefined') {
    const initial = readMotion()
    lastMoving = initial.moving
    lastWidthMoving = initial.widthMoving
    document.addEventListener(LAYOUT_MOTION_EVENT, notify)
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(notify)
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-resizing'] })
    }
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && typeof document !== 'undefined') {
      document.removeEventListener(LAYOUT_MOTION_EVENT, notify)
      observer?.disconnect()
      observer = undefined
    }
  }
}

function containsSecure(node: Node): boolean {
  return (
    node instanceof Element
    && (node.matches('[data-secure]') || (node.firstElementChild !== null && node.querySelector('[data-secure]') !== null))
  )
}

/**
 * Watches a width-held container while a drag or pane transition is active so any `[data-secure]` surface arriving
 * mid-motion releases the hold immediately and is never clipped by a moving pane edge.
 */
export function watchSecureArrival(element: HTMLElement, onSecure: () => void): () => void {
  if (typeof MutationObserver !== 'function') return () => {}
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.target instanceof Element && record.target.hasAttribute('data-secure')) {
          onSecure()
          return
        }
        continue
      }
      for (const node of record.addedNodes) {
        if (containsSecure(node)) {
          onSecure()
          return
        }
      }
    }
  })
  observer.observe(element, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-secure'] })
  return () => observer.disconnect()
}
