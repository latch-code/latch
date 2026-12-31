import { useEffect, useRef, type RefObject } from 'react'
import { isKeyboardFocusVisible } from '@latch-code/ui'

/** How long the pointer rests on a row before its session is read: past a pass over the list, well before a click. */
export const ROW_REST_MS = 100
const ROW = 'button.session-item-main[data-task-id], button.space-agent[data-prefetch-task-id]'

const rowTaskId = (row: HTMLElement | null): string | undefined => row?.dataset.taskId ?? row?.dataset.prefetchTaskId

/**
 * Reads a session ahead while the pointer rests on its sidebar row, on primary pointerdown (so the fetch begins before
 * click fires and is adopted by `select`), or when keyboard focus lands on it. Leaving that row stops the wait and the
 * read. A row that appears under a stationary pointer should not start one. `pressed`: the session is being opened,
 * told even when its read has begun or ended.
 */
export function useRowPrefetch(
  container: RefObject<HTMLElement | null>,
  prefetch: (id: string | null, pressed?: boolean) => void,
  enabled: boolean,
): void {
  const latest = useRef(prefetch)
  latest.current = prefetch
  useEffect(() => {
    const root = container.current
    if (!root || !enabled) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let target: string | null = null
    const rowOf = (node: EventTarget | null) => (node instanceof Element ? node.closest<HTMLElement>(ROW) : null)
    const stop = () => {
      clearTimeout(timer)
      timer = undefined
      if (target === null) return
      target = null
      latest.current(null)
    }
    const start = (id: string, pressed = false) => {
      if (id === target && !pressed) return
      if (id !== target) stop()
      else {
        clearTimeout(timer)
        timer = undefined
      }
      target = id
      if (pressed) {
        latest.current(id, true)
        return
      }
      timer = setTimeout(() => {
        timer = undefined
        latest.current(id)
      }, ROW_REST_MS)
    }
    const move = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      const id = rowTaskId(rowOf(event.target))
      if (id) start(id)
    }
    const down = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || event.button !== 0) return
      const id = rowTaskId(rowOf(event.target))
      if (id) start(id, true)
    }
    const leave = (event: PointerEvent | FocusEvent) => {
      const from = rowOf(event.target)
      // Pressing a row takes focus from the one opened before it: only leaving the awaited row itself ends its read.
      if (from && rowTaskId(from) === target && rowOf(event.relatedTarget) !== from) stop()
    }
    const focus = (event: FocusEvent) => {
      const row = rowOf(event.target)
      const id = rowTaskId(row)
      if (id && isKeyboardFocusVisible(row)) start(id)
    }
    root.addEventListener('pointermove', move, { passive: true })
    root.addEventListener('pointerdown', down)
    root.addEventListener('pointerout', leave)
    root.addEventListener('focusin', focus)
    root.addEventListener('focusout', leave)
    return () => {
      root.removeEventListener('pointermove', move)
      root.removeEventListener('pointerdown', down)
      root.removeEventListener('pointerout', leave)
      root.removeEventListener('focusin', focus)
      root.removeEventListener('focusout', leave)
      stop()
    }
  }, [container, enabled])
}
