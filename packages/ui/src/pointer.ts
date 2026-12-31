import { useEffect, type RefObject } from 'react'

/**
 * Where the pointer itself last moved to, for the whole page. Content that scrolls or shifts under a still pointer gives
 * the elements arriving there pointer enter events at that same spot: hover follows only the pointer's own movement.
 */
const last = { x: Number.NaN, y: Number.NaN }
let moving = false
const moves = new Set<() => void>()
let watching = false

/** Starts following the pointer and pointer-acquired focus modality: once per page. */
const NON_TEXT_INPUTS = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file', 'image'])
const SELECTABLE_CONTENT =
  'input, textarea, select, [contenteditable="true"], .cm-editor, .xterm, pre, .message-content, .user-bubble-text, .tool-output-scroll, .reasoning-content, .file-preview, .diff-body, .diff-split-side, .sheet-grid, .sim-log, .delivery-output'
const NAVIGATION_KEYS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'])

function isTextEntry(element: Element): boolean {
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return true
  if (element instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(element.type)
  return (element as HTMLElement).isContentEditable || element.closest('[contenteditable="true"], .cm-editor, .xterm') !== null
}

/** Whether `element` currently shows genuine keyboard focus (not a pointer click promoted by a bare Shift/IME key). */
export function isKeyboardFocusVisible(element: Element | null | undefined): boolean {
  return !!element && element.matches(':focus-visible') && !(element instanceof HTMLElement && 'pointerFocus' in element.dataset)
}

export function watchPointer(): void {
  if (watching || typeof window === 'undefined') return
  watching = true
  let pointerPressed = false
  let pointerClickPending = false
  let releaseTimer: ReturnType<typeof setTimeout> | undefined
  const clearPointerClick = () => {
    pointerClickPending = false
    clearTimeout(releaseTimer)
    releaseTimer = undefined
  }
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
  window.addEventListener(
    'pointerdown',
    event => {
      clearTimeout(releaseTimer)
      releaseTimer = undefined
      pointerPressed = true
      pointerClickPending = false
      if (
        document.activeElement instanceof HTMLElement
        && !isTextEntry(document.activeElement)
        && event.target instanceof Node
        && document.activeElement.contains(event.target)
      ) {
        document.activeElement.dataset.pointerFocus = ''
      }
      if (
        event.shiftKey
        && event.button === 0
        && event.pointerType !== 'touch'
        && event.target instanceof Element
        && !event.target.closest(SELECTABLE_CONTENT)
      ) {
        const selection = window.getSelection()
        if (selection?.isCollapsed) selection.removeAllRanges()
      }
    },
    { capture: true, passive: true },
  )
  window.addEventListener(
    'pointerup',
    () => {
      pointerPressed = false
      pointerClickPending = true
      clearTimeout(releaseTimer)
      releaseTimer = setTimeout(clearPointerClick, 0)
    },
    { capture: true, passive: true },
  )
  window.addEventListener(
    'pointercancel',
    () => {
      pointerPressed = false
      clearPointerClick()
    },
    { capture: true, passive: true },
  )
  window.addEventListener(
    'focusin',
    event => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if ((pointerPressed || pointerClickPending) && !isTextEntry(target)) {
        target.dataset.pointerFocus = ''
      } else {
        delete target.dataset.pointerFocus
      }
    },
    true,
  )
  window.addEventListener(
    'focusout',
    event => {
      if (event.target instanceof HTMLElement) delete event.target.dataset.pointerFocus
    },
    true,
  )
  window.addEventListener(
    'keydown',
    event => {
      if (event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return
      if (!NAVIGATION_KEYS.has(event.key)) return
      pointerPressed = false
      clearPointerClick()
      if (document.activeElement instanceof HTMLElement) delete document.activeElement.dataset.pointerFocus
    },
    true,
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
