import {
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'

const THRESHOLD = 6
const EDGE = 36
// Leave the insertion line visible beyond the first or last shelf when edge scrolling stops.
const GAP = 8

/** The gap between projects, including the gaps before the first and after the last. Read only the
 * headings along the search path: a sticky heading, a live session or a scroll can change their positions. */
function gapAt(shelves: HTMLElement[], from: number, y: number): number {
  let low = 0
  let high = shelves.length
  while (low < high) {
    const mid = (low + high) >> 1
    const head = shelves[mid].firstElementChild!.getBoundingClientRect()
    // Dropping on the centre of the name works from either direction.
    if (y < head.top + head.height / 2 + (mid < from ? 2 : -2)) high = mid
    else low = mid + 1
  }
  return low
}

/** Leave the list and its session rows in place until release. Only the floating name and one insertion line move. */
export function useProjectReorder(ids: string[], save: ((order: string[]) => void) | undefined) {
  const cancel = useRef<(() => void) | null>(null)
  const dragged = useRef<HTMLButtonElement | null>(null)
  const refocus = useRef<HTMLButtonElement | null>(null)
  // A session update keeps the gesture alive. Switching lists or losing a project cancels it.
  const signature = ids.length > 1 && save ? ids.join('\0') : ''
  useLayoutEffect(() => {
    const button = refocus.current
    refocus.current = null
    if (!signature) {
      dragged.current = null
      return undefined
    }
    if (button?.isConnected) {
      button.focus({ preventScroll: true })
      button.scrollIntoView({ block: 'nearest' })
    }
    return () => cancel.current?.()
  }, [signature])

  if (!signature || !save) return undefined

  const move = (from: number, to: number) => {
    if (from < 0 || from === to || to < 0 || to >= ids.length) return
    const next = ids.slice()
    next.splice(from, 1)
    next.splice(to, 0, ids[from])
    save(next)
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!event.isPrimary || event.button !== 0 || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || cancel.current) return
    const button: HTMLButtonElement = event.currentTarget
    const { pointerId, clientX: startX, clientY: startY } = event
    dragged.current = null
    // On a tablet, sliding the title scrolls the list. Only the icon reserves its touch gesture.
    const touch = event.pointerType === 'touch'
    if (touch && !(event.target instanceof Element && event.target.closest('.project-grip'))) return
    const list = button.closest<HTMLElement>('.session-list')!
    const source = button.closest<HTMLElement>('.session-group')!
    const shelves = Array.from(list.querySelectorAll<HTMLElement>(':scope > [data-shelf^="project:"]'))
    const from = shelves.indexOf(source)
    if (from < 0 || shelves.length !== ids.length) return

    const controller = new AbortController()
    const { signal } = controller
    let ghost: HTMLElement | undefined
    let marked: HTMLElement | undefined
    let frame = 0
    let x = startX
    let y = startY
    const stop = () => {
      controller.abort()
      cancel.current = null
      cancelAnimationFrame(frame)
      ghost?.remove()
      marked?.removeAttribute('data-project-drop')
      source.removeAttribute('data-project-source')
      list.removeAttribute('data-project-drag')
      if (button.hasPointerCapture(pointerId)) button.releasePointerCapture(pointerId)
    }
    const destination = (scroll: boolean) => {
      const bounds = list.getBoundingClientRect()
      if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return from
      const top = shelves[0].getBoundingClientRect().top - GAP
      const bottom = shelves.at(-1)!.getBoundingClientRect().bottom + GAP
      if (y < top || y > bottom) return from
      const gap = gapAt(shelves, from, y)
      // A scroll event schedules the next frame. Stop at the project boundaries, before pinned or unassigned rows.
      if (scroll) {
        const up = bounds.top + EDGE - y
        const down = y - bounds.bottom + EDGE
        if (up > 0 && top < bounds.top) list.scrollTop -= Math.min(Math.ceil(up / 3), bounds.top - top)
        else if (down > 0 && bottom > bounds.bottom) list.scrollTop += Math.min(Math.ceil(down / 3), bottom - bounds.bottom)
      }
      return gap > from ? gap - 1 : gap
    }
    const paint = () => {
      frame = 0
      if (!ghost) return
      const to = destination(true)
      const target = from === to ? undefined : shelves[to]
      if (marked !== target) {
        marked?.removeAttribute('data-project-drop')
        marked = target
        if (marked) marked.dataset.projectDrop = to < from ? 'before' : 'after'
      }
      // A finger starts at the left edge. Keep the target name readable beside it.
      ghost.style.transform = `translate3d(${x + (touch ? 88 : 12)}px, ${y + (touch ? -52 : 12)}px, 0)`
    }
    const schedule = () => {
      if (ghost && !frame) frame = requestAnimationFrame(paint)
    }
    button.setPointerCapture(pointerId)
    cancel.current = stop
    button.addEventListener(
      'pointermove',
      moved => {
        if (moved.pointerId !== pointerId) return
        x = moved.clientX
        y = moved.clientY
        if (!ghost) {
          if (Math.hypot(x - startX, y - startY) < THRESHOLD) return
          dragged.current = button
          ghost = document.createElement('span')
          ghost.className = 'project-drag-preview'
          ghost.setAttribute('aria-hidden', 'true')
          ghost.textContent = button.textContent
          source.dataset.projectSource = ''
          list.dataset.projectDrag = ''
          list.append(ghost)
        }
        schedule()
      },
      { signal },
    )
    button.addEventListener(
      'pointerup',
      released => {
        if (released.pointerId !== pointerId) return
        x = released.clientX
        y = released.clientY
        const to = ghost ? destination(false) : from
        stop()
        move(from, to)
      },
      { signal },
    )
    button.addEventListener('lostpointercapture', stop, { signal })
    button.addEventListener('pointercancel', stop, { signal })
    list.addEventListener('scroll', schedule, { signal })
    window.addEventListener('blur', stop, { signal })
    window.addEventListener('resize', stop, { signal })
    window.addEventListener(
      'keydown',
      key => {
        if (key.key !== 'Escape') return
        key.preventDefault()
        key.stopPropagation()
        stop()
      },
      { capture: true, signal },
    )
  }

  return {
    onPointerDown,
    'aria-keyshortcuts': 'Alt+ArrowUp Alt+ArrowDown',
    onKeyDown(event: ReactKeyEvent<HTMLButtonElement>) {
      if (!event.altKey || event.shiftKey || event.ctrlKey || event.metaKey || cancel.current) return
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      event.preventDefault()
      const shelf = event.currentTarget.closest<HTMLElement>('.session-group')!
      const from = ids.findIndex(id => shelf.dataset.shelf === `project:${id}`)
      const to = from + (event.key === 'ArrowUp' ? -1 : 1)
      if (from < 0 || !ids[to]) return
      refocus.current = event.currentTarget
      move(from, to)
    },
    onClickCapture(event: ReactMouseEvent<HTMLButtonElement>) {
      // Pointer capture sends the end-of-drag click back to the fold button, even for a cancelled drag.
      if (event.detail && dragged.current === event.currentTarget) {
        event.preventDefault()
        event.stopPropagation()
      }
      dragged.current = null
    },
  }
}

export type ProjectReorder = ReturnType<typeof useProjectReorder>
