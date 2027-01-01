import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { isSkipped, observeSize } from '../../hooks/sharedResize.ts'
import { registerAuthorityCleanup } from '../../core/authorityRegistry.ts'
import { useApi } from '../../core/hostScope.tsx'
import {
  initialSpan,
  isMounted,
  NEED_MARGIN,
  nextSpan,
  spanAt,
  TurnHeights,
  WANT_MARGIN,
  type TurnSpan,
} from '../../components/transcriptWindow.ts'

/** Rooms with at most this many timeline blocks mount every block directly. */
export const ROOM_WINDOW_FROM_BLOCKS = 50
const TOUCHED_LIMIT = 32
const PINNED_LIMIT = 8

const roomBlockHeights = new TurnHeights()
registerAuthorityCleanup(() => {
  roomBlockHeights.clear()
})

export function clearRoomBlockHeights(): void {
  roomBlockHeights.clear()
}

const sameSpan = (left: TurnSpan | undefined, right: TurnSpan | undefined) =>
  left === right || (left !== undefined && right !== undefined && left.start === right.start && left.end === right.end)

export interface RoomBlockWindowInput {
  scroller: RefObject<Element | null>
  roomId: string
  keys: readonly string[]
  /** Extra block keys that must stay mounted (running messages, anchored row, etc.). */
  keepKeys: readonly string[]
  /** How many blocks there are with every round open. Folding one must not switch windowing, which remounts each block. */
  size?: number
  enabled?: boolean
}

export interface RoomBlockWindow {
  active: boolean
  mounted: (index: number) => boolean
  heightOf: (key: string) => number
  slotRef: (key: string, element: HTMLElement | null) => void
  /** Synchronously mounts a windowed-out block so jump-to-message can query and scroll to it immediately. */
  ensureKeyMounted: (key: string) => boolean
}

const NO_KEYS: readonly string[] = []

/** Where the window starts now. A block that folded away hands over to the next one left, and to the row that took it in. */
function startAfterChange(before: readonly string[], start: number, keyIndex: ReadonlyMap<string, number>): number | undefined {
  for (let i = start; i < before.length; i += 1) {
    const index = keyIndex.get(before[i]!)
    if (index !== undefined) return i === start ? index : Math.max(0, index - 1)
  }
  return undefined
}

/**
 * Viewport block windowing for long Agent Rooms (>50 timeline blocks). Mirrors Transcript's
 * windowing contract: preserves scroll anchor, jump-to-message, focus, click-unfolded state,
 * and cross-block text selection while replacing far blocks with measured-height slots.
 */
export function useRoomBlockWindow({
  scroller,
  roomId: room,
  keys,
  keepKeys,
  size = keys.length,
  enabled = true,
}: RoomBlockWindowInput): RoomBlockWindow {
  const roomId = useApi().scope + room
  const [printing, setPrinting] = useState(false)
  const active = enabled && !printing && size > ROOM_WINDOW_FROM_BLOCKS
  const count = keys.length
  const keyIndex = useMemo(() => new Map(keys.map((key, index) => [key, index])), [keys])

  const [state, setState] = useState<{ roomId: string; span: TurnSpan; keys: readonly string[] } | undefined>(undefined)
  let span = state?.roomId === roomId ? state.span : undefined
  if (active && span && state && keys[span.start] !== state.keys[span.start]) {
    const start = startAfterChange(state.keys, span.start, keyIndex)
    span = start === undefined ? undefined : { start, end: Math.min(count, start + span.end - span.start) }
    if (span) setState({ roomId, span, keys })
  }
  if (active && !span) {
    const extent = (typeof window === 'undefined' ? 1000 : window.innerHeight) * (1 + WANT_MARGIN)
    span = initialSpan(count, index => roomBlockHeights.height(roomId, keys[index]!), extent)
    setState({ roomId, span, keys })
  }

  const [focusKey, setFocusKey] = useState<string | undefined>(undefined)
  const [touched, setTouched] = useState<{ roomId: string; keys: readonly string[] }>({ roomId, keys: NO_KEYS })
  const touchedKeys = touched.roomId === roomId ? touched.keys : NO_KEYS
  const [pinned, setPinned] = useState<{ roomId: string; keys: readonly string[] }>({ roomId, keys: NO_KEYS })
  const pinnedKeys = pinned.roomId === roomId ? pinned.keys : NO_KEYS
  const [selection, setSelection] = useState<TurnSpan | undefined>(undefined)

  const kept = useMemo(() => {
    const spans: TurnSpan[] = []
    const addKey = (key: string | undefined) => {
      if (key === undefined) return
      const index = keyIndex.get(key)
      if (index !== undefined) spans.push({ start: index, end: index + 1 })
    }
    addKey(focusKey)
    if (selection) spans.push(selection)
    for (const key of touchedKeys) addKey(key)
    for (const key of pinnedKeys) addKey(key)
    for (const key of keepKeys) addKey(key)
    return spans
  }, [focusKey, keyIndex, selection, touchedKeys, pinnedKeys, keepKeys])

  const mounted = useCallback(
    (index: number) => !active || span === undefined || isMounted(index, count, span, kept),
    [active, span, count, kept],
  )

  const live = useRef({ active, roomId, keys, keyIndex, span, mounted, scroller })
  live.current = { active, roomId, keys, keyIndex, span, mounted, scroller }
  const [slots] = useState(() => new Map<string, HTMLElement>())
  const [stops] = useState(() => new Map<string, () => void>())
  const frame = useRef<number | null>(null)
  const pendingSpan = useRef<{ roomId: string; span: TurnSpan } | undefined>(undefined)

  const compute = useCallback(() => {
    frame.current = null
    const now = live.current
    const element = now.scroller.current
    if (!now.active || !element) return
    const height = element.clientHeight
    if (height <= 0) return
    const top = element.getBoundingClientRect().top + element.clientTop
    const bounds = (index: number) => {
      const box = slots.get(now.keys[index]!)
      if (!box?.isConnected) return undefined
      const rect = box.getBoundingClientRect()
      return { top: rect.top - top, bottom: rect.bottom - top }
    }
    const visible = spanAt(now.keys.length, bounds, 0, height)
    const need = spanAt(now.keys.length, bounds, -height * NEED_MARGIN, height * (1 + NEED_MARGIN))
    const want = spanAt(now.keys.length, bounds, -height * WANT_MARGIN, height * (1 + WANT_MARGIN))
    if (!visible || !need || !want) return
    const next = nextSpan(now.span, need, want)
    if (sameSpan(now.span, next)) {
      pendingSpan.current = undefined
      return
    }
    let urgent = now.span === undefined
    if (!urgent) {
      for (let index = visible.start; index < visible.end; index++) {
        if (!now.mounted(index)) {
          urgent = true
          break
        }
      }
    }
    if (urgent) {
      pendingSpan.current = undefined
      flushSync(() => {
        setState({ roomId: now.roomId, span: next, keys: now.keys })
      })
      return
    }
    if (pendingSpan.current?.roomId === now.roomId && sameSpan(pendingSpan.current.span, next)) return
    pendingSpan.current = { roomId: now.roomId, span: next }
    startTransition(() => {
      setState({ roomId: now.roomId, span: next, keys: now.keys })
    })
  }, [slots])

  const schedule = useCallback(() => {
    if (frame.current === null && typeof requestAnimationFrame !== 'undefined') frame.current = requestAnimationFrame(compute)
  }, [compute])

  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      frame.current = null
      for (const stop of stops.values()) stop()
      stops.clear()
      slots.clear()
    },
    [slots, stops],
  )

  const slotRef = useCallback(
    (key: string, element: HTMLElement | null) => {
      if (element === null) {
        stops.get(key)?.()
        stops.delete(key)
        slots.delete(key)
        return
      }
      if (slots.get(key) === element) return
      stops.get(key)?.()
      stops.delete(key)
      slots.set(key, element)
      if (element.hasAttribute('data-room-block')) {
        // Skip and measure the same box, including any divider and message margins. Even the first
        // offscreen mount must keep its slot's estimate until the browser lays out its contents.
        element.style.containIntrinsicBlockSize = `auto ${roomBlockHeights.height(roomId, key)}px`
        const stop = observeSize(element, entry => {
          const child = element.firstElementChild
          if (child && isSkipped(child)) return
          const height = entry.borderBoxSize?.[0]?.blockSize ?? element.getBoundingClientRect().height
          const box = entry.contentBoxSize?.[0]?.blockSize ?? entry.contentRect.height
          roomBlockHeights.measure(roomId, key, height, box)
          if (live.current.active && live.current.keyIndex.has(key)) schedule()
        })
        stops.set(key, stop)
      }
    },
    [roomId, slots, stops, schedule],
  )

  useLayoutEffect(() => {
    if (active) schedule()
  }, [active, roomId, keys, span, schedule])

  useEffect(() => {
    const element = scroller.current
    if (!active || !element) return undefined
    const onScroll = () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      compute()
    }
    element.addEventListener('scroll', onScroll, { passive: true })
    const stopSize = observeSize(element, schedule)
    return () => {
      element.removeEventListener('scroll', onScroll)
      stopSize()
    }
  }, [active, scroller, compute, schedule])

  useEffect(() => {
    if (!active || typeof document === 'undefined') return undefined
    const focusOf = (target: EventTarget | null) => {
      const block = target instanceof Element ? target.closest<HTMLElement>('[data-room-block]') : null
      const key = block?.getAttribute('data-room-block') ?? undefined
      return key !== undefined && slots.get(key) === block ? key : undefined
    }
    setFocusKey(focusOf(document.activeElement))
    const onFocus = (event: FocusEvent) => setFocusKey(focusOf(event.target))
    document.addEventListener('focusin', onFocus)
    return () => document.removeEventListener('focusin', onFocus)
  }, [active, slots])

  useEffect(() => {
    if (!active || typeof document === 'undefined') return undefined
    const onTouch = (event: Event) => {
      const block = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-room-block]') : null
      const key = block?.getAttribute('data-room-block') ?? undefined
      if (key === undefined || slots.get(key) !== block) return
      const current = live.current.roomId
      setTouched(previous => {
        const list = previous.roomId === current ? previous.keys : NO_KEYS
        if (list.at(-1) === key) return previous
        return { roomId: current, keys: [...list.filter(item => item !== key), key].slice(-TOUCHED_LIMIT) }
      })
    }
    document.addEventListener('click', onTouch, true)
    document.addEventListener('toggle', onTouch, true)
    return () => {
      document.removeEventListener('click', onTouch, true)
      document.removeEventListener('toggle', onTouch, true)
    }
  }, [active, slots])

  useEffect(() => {
    if (!active || typeof document === 'undefined') return undefined
    const boundary = (node: Node, start: boolean): number | undefined => {
      const now = live.current
      const element = node instanceof Element ? node : node.parentElement
      const block = element?.closest('[data-room-block], [data-room-block-slot]')
      const key = block?.getAttribute('data-room-block') ?? block?.getAttribute('data-room-block-slot') ?? undefined
      if (key !== undefined && slots.get(key) === block) return now.keyIndex.get(key)
      let low = 0,
        high = now.keys.length
      while (low < high) {
        const middle = (low + high) >> 1
        const box = slots.get(now.keys[middle]!)
        if (!box) return undefined
        if (box.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) low = middle + 1
        else high = middle
      }
      return start ? (low < now.keys.length ? low : undefined) : low > 0 ? low - 1 : undefined
    }
    const onSelection = () => {
      const chosen = document.getSelection()
      let next: TurnSpan | undefined
      if (chosen && !chosen.isCollapsed && chosen.rangeCount > 0) {
        const from = boundary(chosen.getRangeAt(0).startContainer, true)
        const to = boundary(chosen.getRangeAt(chosen.rangeCount - 1).endContainer, false)
        if (from !== undefined && to !== undefined && to >= from) next = { start: from, end: to + 1 }
      }
      setSelection(previous => (sameSpan(previous, next) ? previous : next))
    }
    onSelection()
    document.addEventListener('selectionchange', onSelection)
    return () => document.removeEventListener('selectionchange', onSelection)
  }, [active, slots])

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return undefined
    const before = () => flushSync(() => setPrinting(true))
    const after = () => setPrinting(false)
    window.addEventListener('beforeprint', before)
    window.addEventListener('afterprint', after)
    return () => {
      window.removeEventListener('beforeprint', before)
      window.removeEventListener('afterprint', after)
    }
  }, [enabled])

  const heightOf = useCallback((key: string) => roomBlockHeights.height(roomId, key), [roomId])

  const ensureKeyMounted = useCallback((key: string): boolean => {
    const now = live.current
    if (!now.active) return false
    const index = now.keyIndex.get(key)
    if (index === undefined || now.mounted(index)) return false
    flushSync(() => {
      setPinned(previous => {
        const list = previous.roomId === now.roomId ? previous.keys : NO_KEYS
        if (list.includes(key)) return previous
        return { roomId: now.roomId, keys: [...list, key].slice(-PINNED_LIMIT) }
      })
    })
    return true
  }, [])

  return { active, mounted, heightOf, slotRef, ensureKeyMounted }
}
