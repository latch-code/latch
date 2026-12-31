import { useEffect, useRef, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { captureStill, motionAllowed } from './changes.ts'
import { cx } from './internal.ts'
import { UI_COPY, useUiLocale } from './locale.ts'

export type ResizePhase = 'drag' | 'commit'

const LAYOUT_MOTION_KEY = Symbol.for('latch.layoutMotion')
const LAYOUT_MOTION_EVENT = 'latch:layout-motion'

interface LayoutMotionState {
  transitions: number
  widthTransitions: number
  dragging: 'width' | 'height' | null
}

declare global {
  interface Document {
    [LAYOUT_MOTION_KEY]?: LayoutMotionState
  }
}

let activeTransitions = 0
let activeWidthTransitions = 0
let activeDrag: 'width' | 'height' | null = null
const motionListeners = new Set<() => void>()
let resizingObserver: MutationObserver | undefined
let lastMoving = false
let lastWidthMoving = false

function syncMotionDocumentState(): void {
  if (typeof document === 'undefined') return
  const current = document[LAYOUT_MOTION_KEY]
  if (current) {
    current.transitions = activeTransitions
    current.widthTransitions = activeWidthTransitions
    current.dragging = activeDrag
  } else {
    document[LAYOUT_MOTION_KEY] = {
      transitions: activeTransitions,
      widthTransitions: activeWidthTransitions,
      dragging: activeDrag,
    }
  }
}

function readResizing(): { moving: boolean; widthMoving: boolean } {
  const value = typeof document !== 'undefined' ? document.documentElement.dataset.resizing : undefined
  const dragging = activeDrag !== null || value !== undefined
  const widthDragging = activeDrag === 'width' || value === ''
  return {
    moving: dragging || activeTransitions > 0,
    widthMoving: widthDragging || activeWidthTransitions > 0,
  }
}

function notifyLayoutMoving(): void {
  syncMotionDocumentState()
  const next = readResizing()
  if (next.moving === lastMoving && next.widthMoving === lastWidthMoving) return
  lastMoving = next.moving
  lastWidthMoving = next.widthMoving
  if (typeof document !== 'undefined') document.dispatchEvent(new Event(LAYOUT_MOTION_EVENT))
  for (const listener of [...motionListeners]) listener()
}

/** True while any pane resize handle is being dragged or a shell column/drawer transition is in flight. */
export function isLayoutMoving(): boolean {
  return readResizing().moving
}

/** True while a horizontal width resize handle is actively dragged by the pointer. */
export function isWidthDragging(): boolean {
  const value = typeof document !== 'undefined' ? document.documentElement.dataset.resizing : undefined
  return activeDrag === 'width' || value === ''
}

/** True while a horizontal width drag or width-changing pane transition is active (excludes height-only drags). */
export function isWidthResizing(): boolean {
  return readResizing().widthMoving
}

/** Subscribes to start/end of pane drags and layout transitions using one shared root observer. */
export function watchLayoutMoving(listener: () => void): () => void {
  if (motionListeners.size === 0) {
    const initial = readResizing()
    lastMoving = initial.moving
    lastWidthMoving = initial.widthMoving
    if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
      resizingObserver = new MutationObserver(notifyLayoutMoving)
      resizingObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-resizing'] })
    }
  }
  motionListeners.add(listener)
  return () => {
    motionListeners.delete(listener)
    if (motionListeners.size === 0) {
      resizingObserver?.disconnect()
      resizingObserver = undefined
    }
  }
}

/**
 * Marks a pane open/close transition in flight so heavy observers (transcript reflow, Backdrop bitmap resize, tab
 * measurement, panel width hooks) hold steady during the slide and run once when it settles.
 */
export function beginPaneTransition(durationMs: number, options: { width?: boolean } = {}): () => void {
  if (durationMs <= 0 || !motionAllowed() || captureStill()) return () => {}
  const width = options.width !== false
  let active = true
  activeTransitions += 1
  if (width) activeWidthTransitions += 1
  notifyLayoutMoving()
  const end = () => {
    if (!active) return
    active = false
    clearTimeout(timer)
    activeTransitions = Math.max(0, activeTransitions - 1)
    if (width) activeWidthTransitions = Math.max(0, activeWidthTransitions - 1)
    notifyLayoutMoving()
  }
  const timer = setTimeout(end, durationMs)
  return end
}

/**
 * The edge of a pane: an invisible 8px hit zone which shows a 1px line in line-strong after a 300ms hover (at once while dragging,
 * and with the focus ring from the keyboard). It never moves the layout and is never blue.
 *
 * It reports dimensions and leaves the rules to its owner: a drag reports the raw size under the pointer as it moves and
 * once more when it ends; arrows step 8px (32 with
 * Shift), Home and End go to `min` and `max`. Escape during a drag goes back to the size it started from, as one last move
 * and then the end of the drag, which an owner takes as unchanged. Enter toggles a collapsible column or resets the other panes. A double click resets it. The
 * pointer is captured while dragging, so text is not selected and no frame takes the pointer. `edge` is the side of
 * the column the handle is on: `end` for a column on the left (the sidebar), `start` for one on the right.
 */
export function ResizeHandle({
  label,
  value,
  min,
  max,
  collapsed = false,
  edge = 'end',
  orientation = 'vertical',
  onDragStart,
  onResize,
  onReset,
  onToggle,
  className,
  style,
}: {
  /** What the handle resizes, for example 「调整侧栏宽度」. */
  label: string
  /** The pane's width or height in px (0 while shut). */
  value: number
  min: number
  max: number
  collapsed?: boolean
  edge?: 'start' | 'end'
  orientation?: 'vertical' | 'horizontal'
  /** Runs synchronously on pointerdown before the first move so owners can drop layout transitions at once. */
  onDragStart?: () => void
  onResize: (size: number, phase: ResizePhase) => void
  onReset: () => void
  onToggle?: () => void
  className?: string
  style?: CSSProperties
}) {
  useUiLocale()
  const handleRef = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointer: number; position: number; from: number; last: number; cancelled?: true; cleanup: () => void } | null>(null)
  const report = useRef(onResize)
  report.current = onResize
  // Removed in the middle of a drag (the window crossed a breakpoint): the page must not keep the resize cursor and
  // its text unselectable, and the owner ends the drag at the last size it was told, as a release there would.
  useEffect(
    () => () => {
      const current = drag.current
      if (!current) return
      drag.current = null
      current.cleanup()
      delete handleRef.current?.dataset.dragging
      try {
        report.current(current.last, 'commit')
      } finally {
        activeDrag = null
        delete document.documentElement.dataset.resizing
        notifyLayoutMoving()
      }
    },
    [],
  )
  const direction = edge === 'end' ? 1 : -1
  const horizontal = orientation === 'horizontal'
  const position = (event: PointerEvent<HTMLDivElement>) => (horizontal ? event.clientY : event.clientX)
  const sizeAt = (at: number) => (drag.current ? drag.current.from + (at - drag.current.position) * direction : value)

  const finish = (size: number, target?: HTMLDivElement | null) => {
    const current = drag.current
    if (!current) return
    drag.current = null
    current.cleanup()
    const node = target ?? handleRef.current
    if (node) {
      try {
        if (node.hasPointerCapture?.(current.pointer)) node.releasePointerCapture(current.pointer)
      } catch {
        // Ignore release errors when the pointer is already inactive.
      }
      delete node.dataset.dragging
    }
    // Commit before releasing root layout-motion locks so an owner's layout flush never forces a full-transcript reflow inside pointerup.
    try {
      report.current(size, 'commit')
    } finally {
      activeDrag = null
      delete document.documentElement.dataset.resizing
      notifyLayoutMoving()
    }
  }

  const end = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (!current || current.cancelled || current.pointer !== event.pointerId) return
    // Only a release says where the pointer is; a cancelled or lost capture ends at the last size reported.
    const size = event.type === 'pointerup' ? sizeAt(position(event)) : current.last
    finish(size, event.currentTarget)
  }

  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 32 : 8
    const before = horizontal ? 'ArrowUp' : 'ArrowLeft'
    const after = horizontal ? 'ArrowDown' : 'ArrowRight'
    const grow = direction === 1 ? after : before
    const shrink = direction === 1 ? before : after
    const from = collapsed ? min : value
    let next: number | undefined
    if (event.key === grow) next = Math.min(max, from + step)
    else if (event.key === shrink) next = Math.max(min, from - step)
    else if (event.key === 'Home') next = min
    else if (event.key === 'End') next = max
    else if (event.key === 'Enter') {
      event.preventDefault()
      if (onToggle) onToggle()
      else onReset()
      return
    }
    if (next === undefined) return
    event.preventDefault()
    onResize(next, 'commit')
  }

  return (
    <div
      ref={handleRef}
      role="separator"
      aria-orientation={orientation}
      aria-label={label}
      aria-valuenow={collapsed ? min : value}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuetext={collapsed ? UI_COPY.collapsed : UI_COPY.pixels(value)}
      tabIndex={0}
      className={cx('ui-resize-handle', className)}
      data-edge={edge}
      data-dragging={drag.current ? '' : undefined}
      style={style}
      onKeyDown={keydown}
      onDoubleClick={() => {
        onReset()
      }}
      onPointerDown={event => {
        if (event.isPrimary === false || event.button !== 0 || drag.current) return
        // No text selection starts, and the pointer stays with the handle over frames and other elements.
        event.preventDefault()
        const target = event.currentTarget
        try {
          target.setPointerCapture(event.pointerId)
        } catch {
          // Synthetic or already-inactive pointers may reject capture.
        }
        const from = collapsed ? 0 : Math.min(Math.max(value, min), max)
        const onBlur = () => {
          const active = drag.current
          if (!active || active.cancelled) return
          finish(active.last, target)
        }
        // `from` is clamped; the size the owner gave is what it recognises as unchanged.
        const before = collapsed ? 0 : value
        // The focus is wherever it was before the press, so the key is taken before anything there can act on it.
        const onKey = (key: globalThis.KeyboardEvent) => {
          if (key.key !== 'Escape' || key.isComposing) return
          key.preventDefault()
          key.stopImmediatePropagation()
          const active = drag.current
          if (!active || active.cancelled) return
          active.cancelled = true
          active.last = before
          // Owners paint a drag straight onto the page in a frame of their own, which this one follows. Ended at once,
          // their render would find the size it last drew and leave the dragged one on screen.
          report.current(before, 'drag')
          requestAnimationFrame(() => {
            if (drag.current === active) finish(before, target)
          })
        }
        window.addEventListener('blur', onBlur)
        window.addEventListener('keydown', onKey, true)
        drag.current = {
          pointer: event.pointerId,
          position: position(event),
          from,
          last: from,
          cleanup: () => {
            window.removeEventListener('blur', onBlur)
            window.removeEventListener('keydown', onKey, true)
          },
        }
        // Notify motion watchers BEFORE mutating :root[data-resizing] or target[data-dragging] so transcript width-hold
        // and Backdrop box reads hit the clean layout tree instead of forcing a synchronous full-document style recalc.
        activeDrag = horizontal ? 'height' : 'width'
        notifyLayoutMoving()
        target.dataset.dragging = ''
        document.documentElement.dataset.resizing = horizontal ? 'horizontal' : ''
        try {
          onDragStart?.()
        } catch (error) {
          const started = drag.current
          drag.current = null
          started?.cleanup()
          try {
            if (target.hasPointerCapture?.(event.pointerId)) target.releasePointerCapture(event.pointerId)
          } catch {
            // Ignore release errors when capture was not held.
          }
          delete target.dataset.dragging
          activeDrag = null
          delete document.documentElement.dataset.resizing
          notifyLayoutMoving()
          throw error
        }
      }}
      onPointerMove={event => {
        if (drag.current?.pointer !== event.pointerId || drag.current.cancelled) return
        drag.current.last = sizeAt(position(event))
        onResize(drag.current.last, 'drag')
      }}
      onPointerUp={event => {
        end(event)
      }}
      onPointerCancel={event => {
        end(event)
      }}
      onLostPointerCapture={event => {
        end(event)
      }}
    />
  )
}
