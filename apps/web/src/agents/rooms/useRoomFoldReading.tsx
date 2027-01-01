import { Component, useCallback, useRef, type ReactElement, type RefObject } from 'react'
import { EASING, enter, flipFrom } from '@latch-code/ui'
import { roomFoldKey, type RoomFold, type RoomFoldPlan } from './roomFold.ts'

/** A row's key as the stream shows it: windowed or not, drawn or only its slot. Notes and dividers have none. */
export function roomRowKey(row: Element): string | null {
  return (
    row.getAttribute('data-room-block')
    ?? row.getAttribute('data-room-block-slot')
    ?? row.getAttribute('data-room-message-id')
    ?? row.getAttribute('data-room-row')
  )
}

export function findRoomRow(stream: Element, key: string): Element | undefined {
  for (const row of stream.children) if (roomRowKey(row) === key) return row
  return undefined
}

interface Reading {
  scroller: RefObject<HTMLDivElement | null>
  stream: RefObject<HTMLDivElement | null>
  /** Whether the reader follows the newest message. A press decides it anew. */
  following: RefObject<boolean>
  /** Set while the room returns to a saved position, or glides to a message: that one moves the page. */
  moving: () => boolean
  scrollTo: (scroller: HTMLDivElement, top: number) => void
  onFollow: (following: boolean) => void
  /** The page now stands where it should: nothing else has to correct this change. */
  onKept: () => void
}

interface View {
  roomId: string
  plan: RoomFoldPlan
  opened: ReadonlySet<string>
  leftOut: ReadonlyMap<string, RoomFold>
}

interface Place {
  key: string
  row: Element
  top: number
}

interface Snapshot {
  kind: 'bottom' | 'pressed' | 'reading'
  /** What stays where it is: the first of these that is still there. */
  places: Place[]
  /** The rows within a page of what is in sight. Empty where nothing may move. */
  near: ReadonlySet<Element>
  slide: () => void
}

/** The rows between two heights of the window, from the top down. */
function rowsBetween(list: Element, from: number, to: number): HTMLElement[] {
  const rows = list.children as HTMLCollectionOf<HTMLElement>
  let start = 0
  let end = rows.length
  while (start < end) {
    const mid = (start + end) >>> 1
    if (rows[mid]!.getBoundingClientRect().bottom <= from) start = mid + 1
    else end = mid
  }
  const found: HTMLElement[] = []
  for (let i = start; i < rows.length && rows[i]!.getBoundingClientRect().top < to; i += 1) found.push(rows[i]!)
  return found
}

/** Read before the change, so a class. It draws nothing. */
class RoomPlace extends Component<View & { reading: RefObject<Reading>; pressed: RefObject<string | undefined> }> {
  override getSnapshotBeforeUpdate(previous: View): Snapshot | null {
    const { reading, pressed, roomId, plan, opened } = this.props
    if (previous.roomId !== roomId || (previous.plan === plan && previous.opened === opened)) return null
    const press = pressed.current
    pressed.current = undefined
    const { scroller, stream, following, moving } = reading.current
    const list = stream.current
    if (!scroller.current || !list || scroller.current.clientHeight <= 0 || (!press && moving())) return null
    const box = scroller.current.getBoundingClientRect()
    const placeOf = (key: string, row: Element): Place => ({ key, row, top: row.getBoundingClientRect().top - box.top })
    let kind: Snapshot['kind'] = following.current ? 'bottom' : 'reading'
    const places: Place[] = []
    const row = press ? findRoomRow(list, press) : undefined
    if (press && row) {
      kind = 'pressed'
      places.push(placeOf(press, row))
    } else if (kind === 'reading') {
      for (const read of rowsBetween(list, box.top, box.bottom)) {
        const key = roomRowKey(read)
        if (key) places.push(placeOf(key, read))
      }
    }
    const around = rowsBetween(list, box.top - box.height, box.bottom + box.height)
    // Nothing slides past a card that asks for an approval.
    const near = around.some(item => item.querySelector('[data-secure]')) ? [] : around
    return { kind, places, near: new Set(near), slide: flipFrom(near, { easing: EASING.panel, limit: Infinity, reach: box.height }) }
  }

  override componentDidUpdate(_previous: View, _state: unknown, before: Snapshot | null): void {
    if (!before) return
    const { scroller, stream, following, scrollTo, onFollow, onKept } = this.props.reading.current
    const page = scroller.current
    const list = stream.current
    if (!page || !list) return
    if (before.kind === 'bottom' || (before.kind === 'pressed' && following.current)) scrollTo(page, page.scrollHeight)
    else {
      const top = page.getBoundingClientRect().top
      for (const place of before.places) {
        // A folded row gives its place to its round's row. Where the reader was past its start, that row must still be in sight.
        const fold = place.row.isConnected ? undefined : this.props.leftOut.get(place.key)
        const row = place.row.isConnected ? place.row : findRoomRow(list, fold ? roomFoldKey(fold) : place.key)
        if (!row) continue
        scrollTo(page, page.scrollTop + row.getBoundingClientRect().top - top - (fold ? Math.max(0, place.top) : place.top))
        break
      }
      // Only at the very end: whoever follows is taken there before the paint, and the pressed row with them.
      if (before.kind === 'pressed') onFollow(page.scrollHeight - page.scrollTop - page.clientHeight <= 1)
    }
    onKept()
    // The page stands where it should. What moved around it slides there, and what came fades in.
    before.slide()
    if (before.near.size === 0) return
    const { top, bottom } = page.getBoundingClientRect()
    for (const row of rowsBetween(list, top, bottom)) if (!before.near.has(row)) enter(row)
  }

  override render() {
    return null
  }
}

/**
 * Keeps the page still when a round folds or opens: the pressed row stays under the pointer, the newest message stays in
 * sight for a reader who follows it, and anyone reading further up keeps their line. The rest slides to its new place.
 */
export function useRoomFoldReading(reading: Reading, view: View): { place: ReactElement; press: (fold: RoomFold, open: boolean) => void } {
  const latest = useRef(reading)
  latest.current = reading
  const pressed = useRef<string | undefined>(undefined)
  const press = useCallback((fold: RoomFold, open: boolean) => {
    pressed.current = roomFoldKey(fold)
    // The page grows below the pressed row. Following on would pull that row out of sight before the first paint.
    if (open) latest.current.following.current = false
  }, [])
  return { place: <RoomPlace {...view} reading={latest} pressed={pressed} />, press }
}
