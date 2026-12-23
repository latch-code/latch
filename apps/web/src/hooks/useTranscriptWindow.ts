import {
  createContext,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react'
import { flushSync } from 'react-dom'
import { useApi } from '../core/hostScope.tsx'
import { observeSize } from './sharedResize.ts'
import {
  NEED_MARGIN,
  WANT_MARGIN,
  holdTranscriptRows,
  initialSpan,
  isMounted,
  nextSpan,
  requestedRows,
  spanAt,
  subscribeRequestedRows,
  turnHeights,
  type TurnSpan,
} from '../components/transcriptWindow.ts'

/** Registers a turn's box, or the slot standing in for it, with its transcript's window; returns the way to let go. */
export type TurnSlotRef = (turnKey: string, element: HTMLElement) => () => void

export const TurnSlotContext = createContext<TurnSlotRef | undefined>(undefined)

export interface TranscriptWindowInput {
  /** The transcript's scrollport. Without one every turn is mounted. */
  scroller: RefObject<Element | null> | undefined
  sessionId: string
  getReadingMessageId?: ((sessionId: string) => string | null) | undefined
  /** The settled turns' keys, in order. */
  keys: readonly string[]
  /** Long enough to window, and nothing (in-session find) needs every turn in the document. */
  enabled: boolean
  /** Rows whose turns stay mounted: the row being revealed, approvals and questions. */
  keepIds: readonly string[]
  indexOf: (messageId: string) => number | undefined
}

export interface TranscriptWindow {
  active: boolean
  mounted: (index: number) => boolean
  /** Changes whenever `mounted` may answer differently. */
  signature: string
  slot: TurnSlotRef
}

const NO_KEYS: readonly string[] = []
/** How many turns the reader clicked in stay mounted to keep what they unfolded there. */
const TOUCHED_LIMIT = 32

const sameSpan = (left: TurnSpan | undefined, right: TurnSpan | undefined) =>
  left === right || (left !== undefined && right !== undefined && left.start === right.start && left.end === right.end)

function blockPadding(element: Element): number {
  const style = getComputedStyle(element)
  return (
    (Number.parseFloat(style.paddingTop) || 0)
    + (Number.parseFloat(style.paddingBottom) || 0)
    + (Number.parseFloat(style.borderTopWidth) || 0)
    + (Number.parseFloat(style.borderBottomWidth) || 0)
  )
}

/**
 * Mounts the settled turns near the viewport of a long conversation, the newest few, and any turn that holds focus, the
 * selection, a row being revealed or asked for, an approval or a question. The window moves by scroll position math on
 * the turns' own boxes, so it is right however wrong an estimate was; each mounted turn's height is kept for its slot.
 */
export function useTranscriptWindow({
  scroller,
  sessionId,
  getReadingMessageId,
  keys,
  enabled,
  keepIds,
  indexOf,
}: TranscriptWindowInput): TranscriptWindow {
  const heightsOwner = useApi().scope + sessionId
  const [printing, setPrinting] = useState(false)
  const active = enabled && !printing && scroller !== undefined
  const count = keys.length
  const keyIndex = useMemo(() => new Map(keys.map((key, index) => [key, index])), [keys])
  // A refreshed page can drop turns above the reader as well as add them. Keep the same turns mounted before layout.
  const [state, setState] = useState<{ sessionId: string; span: TurnSpan; first: string | undefined } | undefined>(undefined)
  let span = state?.sessionId === sessionId ? state.span : undefined
  if (active && span && state?.first !== undefined && keys[span.start] !== state.first) {
    const start = keyIndex.get(state.first)
    if (start === undefined) span = undefined
    else {
      span = { start, end: Math.min(count, start + span.end - span.start) }
      setState({ sessionId, span, first: state.first })
    }
  }
  if (active && !span) {
    const extent = (typeof window === 'undefined' ? 1000 : window.innerHeight) * (1 + WANT_MARGIN)
    const anchor = getReadingMessageId?.(sessionId)
    span = initialSpan(count, index => turnHeights.height(heightsOwner, keys[index]!), extent, anchor ? indexOf(anchor) : undefined)
    setState({ sessionId, span, first: keys[span.start] })
  }

  const [focusKey, setFocusKey] = useState<string | undefined>(undefined)
  // Turns the reader clicked or opened something in: they keep the folds and "show more" the reader chose.
  const [touched, setTouched] = useState<{ sessionId: string; keys: readonly string[] }>({ sessionId, keys: [] })
  const touchedKeys = touched.sessionId === sessionId ? touched.keys : NO_KEYS
  const [selection, setSelection] = useState<TurnSpan | undefined>(undefined)
  const requested = useSyncExternalStore(subscribeRequestedRows, requestedRows, requestedRows)
  const kept = useMemo(() => {
    const spans: TurnSpan[] = []
    const focused = focusKey === undefined ? undefined : keyIndex.get(focusKey)
    if (focused !== undefined) spans.push({ start: focused, end: focused + 1 })
    if (selection) spans.push(selection)
    for (const key of touchedKeys) {
      const index = keyIndex.get(key)
      if (index !== undefined) spans.push({ start: index, end: index + 1 })
    }
    for (const id of [...keepIds, ...requested]) {
      const index = indexOf(id)
      if (index !== undefined) spans.push({ start: index, end: index + 1 })
    }
    return spans
  }, [focusKey, keyIndex, selection, touchedKeys, keepIds, requested, indexOf])
  const signature = active && span ? `${count}|${span.start}-${span.end}|${kept.map(item => `${item.start}-${item.end}`).join(',')}` : 'all'
  const mounted = useCallback(
    (index: number) => !active || span === undefined || isMounted(index, count, span, kept),
    [active, span, count, kept],
  )

  // What the listeners below read when they run, outside any render.
  const live = useRef({ active, sessionId, keys, keyIndex, span, mounted, indexOf, scroller })
  live.current = { active, sessionId, keys, keyIndex, span, mounted, indexOf, scroller }
  const [slots] = useState(() => new Map<string, HTMLElement>())
  const [unstyled] = useState((): Array<{ key: string; element: HTMLElement; owner: string }> => [])
  const frame = useRef<number | null>(null)
  const pendingSpan = useRef<{ sessionId: string; span: TurnSpan } | undefined>(undefined)

  const compute = useCallback(() => {
    frame.current = null
    const now = live.current
    const element = now.scroller?.current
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
    // Only invoke synchronous flushSync when the currently visible viewport leaves the mounted turns
    // (imminent blank-frame risk). Speculative want-margin pre-mounts run via startTransition.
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
        setState({ sessionId: now.sessionId, span: next, first: now.keys[next.start] })
      })
      return
    }
    if (pendingSpan.current?.sessionId === now.sessionId && sameSpan(pendingSpan.current.span, next)) return
    pendingSpan.current = { sessionId: now.sessionId, span: next }
    startTransition(() => {
      setState({ sessionId: now.sessionId, span: next, first: now.keys[next.start] })
    })
  }, [slots])
  const schedule = useCallback(() => {
    if (frame.current === null && typeof requestAnimationFrame !== 'undefined') frame.current = requestAnimationFrame(compute)
  }, [compute])
  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current)
      frame.current = null
    },
    [],
  )

  const slot = useCallback<TurnSlotRef>(
    (turnKey, element) => {
      slots.set(turnKey, element)
      let stop: (() => void) | undefined
      if (element.hasAttribute('data-turn')) {
        // A turn that mounts while `content-visibility` skips it takes its slot's height, so mounting it moves nothing.
        const content = turnHeights.measuredContent(heightsOwner, turnKey)
        if (content !== undefined) element.style.containIntrinsicBlockSize = `auto ${content}px`
        // Only settled turns can be skipped by content-visibility. The newest turn is always laid out and its
        // ResizeObserver will have a real height before it needs a slot. Avoid forcing layout on every send.
        else if (element.hasAttribute('data-settled')) unstyled.push({ key: turnKey, element, owner: heightsOwner })
        stop = observeSize(element, entry => {
          const height = entry.borderBoxSize?.[0]?.blockSize ?? element.getBoundingClientRect().height
          const box = entry.contentBoxSize?.[0]?.blockSize ?? entry.contentRect.height
          turnHeights.measure(heightsOwner, turnKey, height, box)
          // The latest turn grows as it streams; what that moves arrives as a scroll.
          if (live.current.active && live.current.keyIndex.has(turnKey)) schedule()
        })
      }
      return () => {
        stop?.()
        if (slots.get(turnKey) === element) slots.delete(turnKey)
      }
    },
    // A new session registers its turns again, so no height is kept under another session's name.
    [slots, unstyled, heightsOwner, schedule],
  )

  // A turn never measured takes its estimate. Every padding is read before any size is written, so mounting many turns
  // at once costs one style pass.
  useLayoutEffect(() => {
    if (unstyled.length === 0) return
    const pending = unstyled.splice(0)
    const paddings = pending.map(({ element }) => (element.isConnected ? blockPadding(element) : 0))
    for (const [index, { key, element, owner }] of pending.entries()) {
      if (element.isConnected) element.style.containIntrinsicBlockSize = `auto ${turnHeights.content(owner, key, paddings[index]!)}px`
    }
  })

  // After each change of what is mounted or what there is, once the reading position has written this commit's scroll.
  useLayoutEffect(() => {
    if (active) schedule()
  }, [active, sessionId, keys, signature, schedule])

  useEffect(() => {
    const element = scroller?.current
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

  // The turn holding focus stays mounted, so focus is never dropped to the page.
  useEffect(() => {
    if (!active || typeof document === 'undefined') return undefined
    const focusOf = (target: EventTarget | null) => {
      const turn = target instanceof Element ? target.closest<HTMLElement>('[data-turn]') : null
      const key = turn?.getAttribute('data-turn') ?? undefined
      return key !== undefined && slots.get(key) === turn ? key : undefined
    }
    setFocusKey(focusOf(document.activeElement))
    const onFocus = (event: FocusEvent) => {
      setFocusKey(focusOf(event.target))
    }
    document.addEventListener('focusin', onFocus)
    return () => {
      document.removeEventListener('focusin', onFocus)
    }
  }, [active, slots])

  // A turn the reader clicked in, or whose disclosure they opened, stays mounted, so what they unfolded is still unfolded
  // when they scroll back. Only the latest TOUCHED_LIMIT turns are held.
  useEffect(() => {
    if (!active || typeof document === 'undefined') return undefined
    const onTouch = (event: Event) => {
      const turn = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-turn]') : null
      const key = turn?.getAttribute('data-turn') ?? undefined
      if (key === undefined || slots.get(key) !== turn) return
      const current = live.current.sessionId
      setTouched(previous => {
        const keys = previous.sessionId === current ? previous.keys : NO_KEYS
        if (keys.at(-1) === key) return previous
        return { sessionId: current, keys: [...keys.filter(item => item !== key), key].slice(-TOUCHED_LIMIT) }
      })
    }
    document.addEventListener('click', onTouch, true)
    document.addEventListener('toggle', onTouch, true)
    return () => {
      document.removeEventListener('click', onTouch, true)
      document.removeEventListener('toggle', onTouch, true)
    }
  }, [active, slots])

  // A selection keeps every turn from its start to its end mounted, so copying it copies all it covers.
  useEffect(() => {
    if (!active || typeof document === 'undefined') return undefined
    const boundary = (node: Node, start: boolean): number | undefined => {
      const now = live.current
      const element = node instanceof Element ? node : node.parentElement
      const turn = element?.closest('[data-turn], [data-turn-slot]')
      const key = turn?.getAttribute('data-turn') ?? turn?.getAttribute('data-turn-slot') ?? undefined
      if (key !== undefined && slots.get(key) === turn) return now.keyIndex.get(key)
      // Outside every turn: how many turns come before it.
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
    return () => {
      document.removeEventListener('selectionchange', onSelection)
    }
  }, [active, slots])

  // Printing prints the whole conversation: every turn is mounted before the page is laid out for paper.
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return undefined
    const before = () => {
      flushSync(() => {
        setPrinting(true)
      })
    }
    const after = () => {
      setPrinting(false)
    }
    window.addEventListener('beforeprint', before)
    window.addEventListener('afterprint', after)
    return () => {
      window.removeEventListener('beforeprint', before)
      window.removeEventListener('afterprint', after)
    }
  }, [enabled])

  // A jump to a row this transcript has windowed out mounts its turn first (`requestTranscriptRow`).
  useEffect(
    () =>
      holdTranscriptRows(messageId => {
        const now = live.current
        if (!now.active) return false
        const index = now.indexOf(messageId)
        return index !== undefined && !now.mounted(index)
      }),
    [],
  )

  return { active, mounted, signature, slot }
}
