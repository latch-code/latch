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
let lastWidthDragging = false

function readMotion(): { moving: boolean; widthMoving: boolean; widthDragging: boolean } {
  if (typeof document === 'undefined') return { moving: false, widthMoving: false, widthDragging: false }
  const value = document.documentElement.dataset.resizing
  const state = document[LAYOUT_MOTION_KEY]
  const widthDragging = state?.dragging === 'width' || value === ''
  return {
    moving: Boolean(state?.dragging) || value !== undefined || (state?.transitions ?? 0) > 0,
    widthMoving: widthDragging || (state?.widthTransitions ?? 0) > 0,
    widthDragging,
  }
}

function notify(): void {
  const next = readMotion()
  if (next.moving === lastMoving && next.widthMoving === lastWidthMoving && next.widthDragging === lastWidthDragging) return
  lastMoving = next.moving
  lastWidthMoving = next.widthMoving
  lastWidthDragging = next.widthDragging
  for (const listener of [...listeners]) listener()
}

/** True while any pane resize handle is being dragged or a shell column/drawer transition is in flight. */
export function isLayoutMoving(): boolean {
  return readMotion().moving
}

/** True while a horizontal width resize handle is actively dragged by the pointer. */
export function isWidthDragging(): boolean {
  return readMotion().widthDragging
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
    lastWidthDragging = initial.widthDragging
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
