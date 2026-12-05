import { useEffect, useRef, type RefObject } from 'react'

/** How long the pointer rests on a row before its session is read: past a pass over the list, well before a click. */
export const ROW_REST_MS = 150
const ROW = 'button.session-item-main[data-task-id]'

/**
 * Reads a session ahead while the pointer rests on its sidebar row, or keyboard focus does, so opening it draws at once.
 * Leaving the row stops the wait and the read; a touch never starts one, since its tap opens the row anyway.
 */
export function useRowPrefetch(container: RefObject<HTMLElement | null>, prefetch: (id: string | null) => void, enabled: boolean): void {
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
    const start = (id: string) => {
      if (id === target) return
      stop()
      target = id
      timer = setTimeout(() => {
        timer = undefined
        latest.current(id)
      }, ROW_REST_MS)
    }
    const over = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      const id = rowOf(event.target)?.dataset.taskId
      if (id) start(id)
    }
    const leave = (event: PointerEvent | FocusEvent) => {
      const from = rowOf(event.target)
      if (from && rowOf(event.relatedTarget) !== from) stop()
    }
    const focus = (event: FocusEvent) => {
      const row = rowOf(event.target)
      if (row?.dataset.taskId && row.matches(':focus-visible')) start(row.dataset.taskId)
    }
    root.addEventListener('pointerover', over)
    root.addEventListener('pointerout', leave)
    root.addEventListener('focusin', focus)
    root.addEventListener('focusout', leave)
    return () => {
      root.removeEventListener('pointerover', over)
      root.removeEventListener('pointerout', leave)
      root.removeEventListener('focusin', focus)
      root.removeEventListener('focusout', leave)
      stop()
    }
  }, [container, enabled])
}
