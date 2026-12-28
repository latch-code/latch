import { Component, type ReactNode, type RefObject } from 'react'

interface Props {
  list: RefObject<HTMLElement | null>
  /** The list's content: another value may have moved its rows. */
  content: unknown
  /** What the person asked the list to show. A change of theirs is not held back. */
  view: unknown
  children: ReactNode
}

type Place = { row: Element; scroller: Element; top: number }

/** The row the person is on, or the first one in sight. At the very top, where nothing is being read, the list may grow. */
function placeIn(list: HTMLElement): Place | null {
  const scroller = list.closest('.agent-wb-scroll')
  if (!scroller) return null
  const box = scroller.getBoundingClientRect()
  const place = (row: Element): Place | null => {
    const { top, bottom } = row.getBoundingClientRect()
    return bottom > box.top && top < box.bottom ? { row, scroller, top } : null
  }
  const active = document.activeElement
  const focused = active && list.contains(active) ? place(active.closest('li') ?? active) : null
  if (focused || scroller.scrollTop === 0) return focused
  for (const row of list.querySelectorAll('li')) {
    const seen = place(row)
    if (seen) return seen
  }
  return null
}

function restore({ row, scroller, top }: Place) {
  const moved = row.isConnected ? row.getBoundingClientRect().top - top : 0
  if (moved) scroller.scrollTop += moved
}

/**
 * Keeps that row where it is on the page when another project moves above it. Read before the change, so a class. A
 * request that arrives above it is drawn first and gets its detail later, so the row is held until the person's next move.
 */
export class KeepListPlace extends Component<Props> {
  #held: { place: Place; end: AbortController } | undefined

  override getSnapshotBeforeUpdate(previous: Props): Place | null {
    const { list, content, view } = this.props
    if (previous.view !== view) this.#release()
    if (!list.current || previous.content === content || previous.view !== view) return null
    // Every snapshot brings a new list. A row still held keeps its first place, so small shifts never add up.
    return this.#held?.place.row.isConnected ? this.#held.place : placeIn(list.current)
  }

  override componentDidUpdate(_previous: Props, _state: unknown, place: Place | null): void {
    if (!place) return
    restore(place)
    if (this.#held?.place !== place) this.#hold(place)
  }

  override componentWillUnmount(): void {
    this.#release()
  }

  override render(): ReactNode {
    return this.props.children
  }

  #release() {
    this.#held?.end.abort()
    this.#held = undefined
  }

  #hold(place: Place) {
    this.#release()
    const end = new AbortController()
    this.#held = { place, end }
    const resized = new ResizeObserver(() => restore(place))
    if (this.props.list.current) resized.observe(this.props.list.current)
    end.signal.addEventListener('abort', () => resized.disconnect())
    for (const move of ['pointerdown', 'keydown', 'wheel', 'touchmove'])
      window.addEventListener(move, () => this.#release(), { capture: true, passive: true, signal: end.signal })
  }
}
