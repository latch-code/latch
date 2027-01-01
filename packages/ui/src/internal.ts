import { createContext, useCallback, useRef, useSyncExternalStore, type Ref, type RefCallback } from 'react'

/** Closes the layer something is shown in, giving focus back to its trigger; outside a layer it does nothing. */
export const LayerClose = createContext<() => void>(() => {})

declare module 'react' {
  // Components pass their geometry to their stylesheet as custom properties (--count, --index, --progress).
  interface CSSProperties {
    [variable: `--${string}`]: string | number | undefined
  }
}

/** Joins the class names that are set. */
export function cx(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(' ')
}

/** One callback ref that feeds every given ref, so a component can keep its own ref and still pass the caller's on. */
export function mergeRefs<T>(...refs: Array<Ref<T> | undefined>): RefCallback<T> {
  return value => {
    for (const ref of refs) {
      if (typeof ref === 'function') ref(value)
      else if (ref) ref.current = value
    }
  }
}

/** Phones (below 768px): popovers, menus, pickers and suggestions become bottom sheets there. */
/** How long a finger rests before its menu or tooltip opens, and how far it may wander meanwhile. */
export const HOLD_MS = 500
export const HOLD_SLOP = 8

export const PHONE_QUERY = '(max-width: 767.98px)'

export const TOUCH_PHONE_QUERY = `${PHONE_QUERY} and (hover: none)`

/** One live MediaQueryList per layer breakpoint, shared by every trigger and created only in the browser. */
function breakpoint(query: string) {
  let media: MediaQueryList | undefined
  let matcher: typeof matchMedia | undefined
  const current = () => {
    if (!media || matcher !== window.matchMedia) {
      matcher = window.matchMedia
      media = window.matchMedia(query)
    }
    return media
  }
  return {
    matches: () => current().matches,
    subscribe: (notify: () => void) => {
      const list = current()
      list.addEventListener('change', notify)
      return () => list.removeEventListener('change', notify)
    },
  }
}

const breakpoints = { [PHONE_QUERY]: breakpoint(PHONE_QUERY), [TOUCH_PHONE_QUERY]: breakpoint(TOUCH_PHONE_QUERY) }
const serverMatches = () => false

export function useMediaQuery(query: keyof typeof breakpoints): boolean {
  const store = breakpoints[query]
  return useSyncExternalStore(store.subscribe, store.matches, serverMatches)
}

export type Orientation = 'horizontal' | 'vertical'

/**
 * Where a key moves the focus in a one-dimensional group (arrows wrap, Home and End go to the ends), skipping the
 * items `usable` rejects; undefined for any other key or when no item is usable.
 */
export function nextIndex(
  key: string,
  current: number,
  count: number,
  orientation: Orientation,
  usable: (index: number) => boolean,
): number | undefined {
  const forward = orientation === 'horizontal' ? 'ArrowRight' : 'ArrowDown'
  const backward = orientation === 'horizontal' ? 'ArrowLeft' : 'ArrowUp'
  if (key === 'Home' || key === 'End') {
    const step = key === 'Home' ? 1 : -1
    for (let index = key === 'Home' ? 0 : count - 1; index >= 0 && index < count; index += step) if (usable(index)) return index
    return undefined
  }
  if (key !== forward && key !== backward) return undefined
  const step = key === forward ? 1 : -1
  for (let offset = 1; offset <= count; offset++) {
    const index = (((current + step * offset) % count) + count) % count
    if (usable(index)) return index
  }
  return undefined
}

/**
 * Typeahead for lists: printable keys typed within half a second form a prefix, and the next item (from `from`,
 * wrapping) whose label starts with it is returned. A space only extends a prefix already being typed, so on its own
 * it still activates the focused item.
 */
export function useTypeahead(): (key: string, labels: readonly string[], from: number) => number | undefined {
  const buffer = useRef('')
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  return useCallback((key, labels, from) => {
    if (key.length !== 1 || (key === ' ' && buffer.current === '')) return undefined
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      buffer.current = ''
    }, 500)
    buffer.current += key.toLocaleLowerCase()
    const prefix = buffer.current
    // A repeated single letter cycles through the items that start with it.
    const repeated = prefix.length > 1 && Array.from(prefix).every(letter => letter === prefix[0])
    const start = prefix.length === 1 || repeated ? from + 1 : from
    for (let offset = 0; offset < labels.length; offset++) {
      const index = (start + offset) % labels.length
      const label = labels[index]?.toLocaleLowerCase() ?? ''
      if (label.startsWith(repeated ? prefix.slice(0, 1) : prefix)) return index
    }
    return undefined
  }, [])
}

export interface AnchorOptions {
  /** Which edge of the trigger the layer lines up with: the start (left) or the end (right). */
  align: 'start' | 'end' | 'center'
  /**
   * Preferred side; the layer flips when the other side has more room. `auto` opens toward the side with more room.
   * `right` is a submenu: beside the anchor with its first row level with the anchor's top, on the left when only that
   * side has room, and slid up to stay inside the window.
   */
  side: 'bottom' | 'top' | 'auto' | 'right'
  gap: number
  /** Scrolls within past this height. */
  maxHeight?: number
  /**
   * The layer's own width (the default), the trigger's (a suggestion list under its input), or the whole visible
   * window's, edge to edge (the same list drawn as a sheet on a phone).
   */
  width?: 'own' | 'anchor' | 'window'
  /**
   * Above its trigger, the layer holds the edge next to the trigger (`bottom`) rather than its top, so content that
   * grows after it opens (a list read once it is shown) grows away from the trigger at once instead of over it until the
   * next placement. Off for a tooltip, whose glide animates `transform`.
   */
  growAway?: boolean
  /** Watch child resizes/mutations inside the layer; disable for tooltips whose React effect already re-pins on updates. */
  watchContent?: boolean
}

/** Keeps a layer 8px inside the window. */
const WINDOW_MARGIN = 8

/**
 * Which side of its trigger a layer `height` tall goes: the preferred side when it fits there whole, else the other
 * side when it fits there whole. When neither side fits whole, initial placement chooses whichever side has more room;
 * once settled on a side, it stays there while at least 240px remain so resizing content does not jump across.
 * Exported for its test.
 */
export function layerSide(height: number, above: number, below: number, side: 'bottom' | 'top', settled = false): 'bottom' | 'top' {
  const [preferred, other] = side === 'top' ? [above, below] : [below, above]
  const flip = side === 'top' ? 'bottom' : 'top'
  if (height <= preferred) return side
  if (height <= other) return flip
  if (!settled) return other > preferred ? flip : side
  return preferred < Math.min(height, 240) && other > preferred ? flip : side
}

/** The part of the window the person sees: on a phone with the keyboard up, the visual viewport above it. */
function visibleWindow(): { top: number; left: number; width: number; height: number } {
  const viewport = window.visualViewport
  return viewport
    ? { top: viewport.offsetTop, left: viewport.offsetLeft, width: viewport.width, height: viewport.height }
    : { top: 0, left: 0, width: innerWidth, height: innerHeight }
}

/**
 * The one placement routine of every layer pinned to a trigger (menus, pickers, popovers, suggestions, tooltips).
 * Places `layer` (a fixed-position element, usually in the top layer) next to `anchor` now, on every resize or scroll
 * of the window or its visible part, whenever the layer itself changes size (its content turns into a taller panel,
 * or it widens), and as the anchor is pushed aside (a panel slides open beside it), until the returned function is
 * called. It writes the position straight onto the element and sets
 * `data-side` to the side it chose and `data-align` to the edge it lines up with, which the entrance reads to grow out
 * of the trigger's corner. Collisions: it flips to the side with room, slides along the edge to stay 8px inside the
 * window, and a layer taller than the room on its side keeps inside with a max-height and scrolls within. Call it once
 * the layer is shown: a hidden layer has no size. When it is no longer called the layer stays where it was, so a
 * closing layer fades out in place.
 */
export function pinLayer(
  anchor: Element | PointAnchor,
  layer: HTMLElement,
  { align, side, gap, maxHeight = Infinity, width: sizing = 'own', growAway = false, watchContent = true }: AnchorOptions,
): () => void {
  // Once placed, the layer prefers the side it is on, so content that changes height does not make it jump across.
  const box = anchor.getBoundingClientRect()
  let stood = box
  const start = visibleWindow()
  let chosen: 'bottom' | 'top' =
    side === 'auto' ? (box.top - start.top > start.top + start.height - box.bottom ? 'top' : 'bottom') : side === 'top' ? 'top' : 'bottom'
  let settled = false
  const place = (initialTarget?: DOMRect, initialView?: ReturnType<typeof visibleWindow>) => {
    const target = initialTarget ?? anchor.getBoundingClientRect()
    stood = target
    const view = initialView ?? visibleWindow()
    const margin = sizing === 'window' ? 0 : WINDOW_MARGIN
    if (sizing === 'anchor') layer.style.width = `${Math.min(target.width, Math.max(0, view.width - 2 * WINDOW_MARGIN))}px`
    else if (sizing === 'window') layer.style.width = `${view.width}px`
    // The whole height, past any max-height it has now. A menu with its own marked scroller reports its unclamped
    // height directly without toggling max-height (avoiding an extra layout pass and preserving its scroll position);
    // other clamped layers (such as a board with fixed height) briefly lift the clamp to measure.
    const rawInnerScroll = layer.querySelector<HTMLElement>('[data-layer-scroll]')
    const innerScroll = rawInnerScroll?.closest('.ui-popover') === layer ? rawInnerScroll : null
    let height: number
    if (innerScroll) {
      height = Math.max(layer.scrollHeight, layer.offsetHeight) + Math.max(0, innerScroll.scrollHeight - innerScroll.clientHeight)
    } else {
      const clamp = layer.style.maxHeight
      const savedTop = clamp ? layer.scrollTop : 0
      if (clamp) layer.style.maxHeight = ''
      height = layer.scrollHeight
      if (clamp) {
        layer.style.maxHeight = clamp
        if (savedTop > 0 && layer.scrollTop !== savedTop) layer.scrollTop = savedTop
      }
    }
    const width = layer.offsetWidth
    if (side === 'right') {
      const room = Math.min(maxHeight, Math.max(0, view.height - 2 * WINDOW_MARGIN))
      const drawn = Math.min(height, room)
      const inset = Number.parseFloat(getComputedStyle(layer).paddingTop) || 0
      const preferredTop =
        align === 'center' ? target.top + (target.height - drawn) / 2 : align === 'end' ? target.bottom - drawn : target.top - inset
      const top = Math.max(view.top + WINDOW_MARGIN, Math.min(preferredTop, view.top + view.height - WINDOW_MARGIN - drawn))
      const edge = view.left + view.width - WINDOW_MARGIN
      const toLeft = target.right + gap + width > edge && target.left - gap - width >= view.left + WINDOW_MARGIN
      const left = toLeft ? target.left - gap - width : Math.max(view.left + WINDOW_MARGIN, Math.min(target.right + gap, edge - width))
      layer.style.bottom = ''
      layer.style.top = `${Math.round(top)}px`
      layer.style.left = `${Math.round(left)}px`
      const held = height > room ? `${Math.floor(room)}px` : ''
      if (layer.style.maxHeight !== held) layer.style.maxHeight = held
      layer.dataset.side = toLeft ? 'left' : 'right'
      layer.dataset.align = align
      return
    }
    const below = view.top + view.height - target.bottom - gap - WINDOW_MARGIN
    const above = target.top - view.top - gap - WINDOW_MARGIN
    chosen = layerSide(height, above, below, chosen, settled)
    settled = true
    const up = chosen === 'top'
    // A context menu has no trigger to leave visible. Slide it within the window before making its items scroll.
    const atPointer = !(anchor instanceof Element)
    // At phone zoom the composer can be outside the visible viewport. Keep the sheet and its filters in reach.
    const sheet = sizing === 'window'
    const viewportRoom = Math.max(0, view.height - 2 * WINDOW_MARGIN)
    const sideRoom = Math.max(0, up ? above : below)
    // When even the roomier side has less than 120px, borrow room within the viewport instead of clipping off-screen.
    const slideIntoView = atPointer || sheet || sideRoom < 120
    const room = Math.min(maxHeight, viewportRoom, atPointer || sheet ? viewportRoom : Math.max(Math.min(120, viewportRoom), sideRoom))
    const drawnHeight = Math.min(height, room)
    const adjacentTop = up ? target.top - gap - drawnHeight : target.bottom + gap
    const top = slideIntoView
      ? Math.max(view.top + WINDOW_MARGIN, Math.min(adjacentTop, view.top + view.height - WINDOW_MARGIN - drawnHeight))
      : adjacentTop
    const preferred = align === 'end' ? target.right - width : align === 'center' ? target.left + (target.width - width) / 2 : target.left
    const left = Math.min(Math.max(view.left + margin, preferred), Math.max(view.left + margin, view.left + view.width - width - margin))
    if (up && growAway && !atPointer) {
      // A fixed layer's `bottom` counts from the layout viewport's bottom edge, the frame `target` is measured in.
      layer.style.top = 'auto'
      const bottom = slideIntoView ? top + drawnHeight : target.top - gap
      layer.style.bottom = `${Math.round(document.documentElement.clientHeight - bottom)}px`
    } else {
      layer.style.bottom = ''
      layer.style.top = `${Math.round(top)}px`
    }
    layer.style.left = `${Math.round(left)}px`
    // Held to the room even while the content fits, so content that grows past it is clamped from its first frame.
    const nextMaxHeight = growAway || height > room ? `${Math.floor(room)}px` : ''
    if (layer.style.maxHeight !== nextMaxHeight) layer.style.maxHeight = nextMaxHeight
    layer.dataset.side = up ? 'top' : 'bottom'
    layer.dataset.align = align
  }
  place(box, start)
  const replace = () => place()
  pinnedLayers.set(layer, replace)
  addEventListener('resize', replace)
  // A scroll that moves the trigger moves the layer with it; one elsewhere (inside the layer) leaves both in place.
  const scrolled = (event: Event) => {
    if (anchor instanceof Element && event.target instanceof Node && event.target.contains(anchor)) place()
  }
  addEventListener('scroll', scrolled, true)
  window.visualViewport?.addEventListener('resize', replace)
  window.visualViewport?.addEventListener('scroll', replace)
  // What pushes the anchor aside neither scrolls nor resizes the window, but what holds the anchor changes size on every
  // frame of it. Most such changes (a reply that grows) leave the anchor where it stood.
  const pushed = new ResizeObserver(() => {
    const now = anchor.getBoundingClientRect()
    if (!moved(stood, now)) return
    place(now)
    // A submenu stands beside this layer.
    repositionPinnedLayers(layer)
  })
  for (const holder of holders(anchor)) pushed.observe(holder)
  // What the layer holds, not the layer: placing changes only the layer's own box (its max-height), which is not
  // watched, so a placement never reports itself back. Content swapped in is watched from its first report.
  // A frame later: placing can resize what is watched (a list as wide as its input), which must not loop back at once.
  let frame = 0
  let resized: ResizeObserver | undefined
  let swapped: MutationObserver | undefined
  if (watchContent || (sizing === 'anchor' && anchor instanceof Element)) {
    resized = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(replace)
    })
    if (sizing === 'anchor' && anchor instanceof Element) resized.observe(anchor)
    if (watchContent) {
      const watch = () => {
        for (const child of layer.children) resized!.observe(child)
      }
      watch()
      swapped = new MutationObserver(watch)
      swapped.observe(layer, { childList: true })
    }
  }
  return () => {
    if (pinnedLayers.get(layer) === replace) pinnedLayers.delete(layer)
    removeEventListener('resize', replace)
    removeEventListener('scroll', scrolled, true)
    window.visualViewport?.removeEventListener('resize', replace)
    window.visualViewport?.removeEventListener('scroll', replace)
    pushed.disconnect()
    cancelAnimationFrame(frame)
    resized?.disconnect()
    swapped?.disconnect()
  }
}

/** Where a layer opened at the pointer stands: a zero-size box at that point (a context menu). */
export interface PointAnchor {
  getBoundingClientRect(): DOMRect
}
export const pointAnchor = (x: number, y: number): PointAnchor => ({ getBoundingClientRect: () => new DOMRect(x, y, 0, 0) })

/** The elements `anchor` stands in, from its parent up to the page; none for a point. */
function holders(anchor: Element | PointAnchor): Element[] {
  const found: Element[] = []
  for (let holder = anchor instanceof Element ? anchor.parentElement : null; holder; holder = holder.parentElement) found.push(holder)
  return found
}

/** Whether a box stands elsewhere, or is larger or smaller. */
const moved = (from: DOMRect, to: DOMRect) =>
  from.left !== to.left || from.top !== to.top || from.right !== to.right || from.bottom !== to.bottom

const pinnedLayers = new WeakMap<Element, () => void>()

/** Keep an open layer with a trigger whose surface moved without a resize. */
export function repositionPinnedLayers(surface: Element): void {
  for (const layer of surface.querySelectorAll(':popover-open:not([role="tooltip"])')) pinnedLayers.get(layer)?.()
}

/**
 * Calls `onMove` when a scroll moves `anchor` by a pixel or more from where it was when this was called (the moment a
 * layer pinned to it opened), until the returned function is called. A scroll elsewhere (the transcript following a
 * stream) leaves the anchor in place. So does a scroll that happened as the layer opened, such as focus or a click
 * scrolling an off-screen trigger into view: the browser reports it a frame later, after the anchor has settled.
 * A list that changed size (the window turned, a panel slid open beside it) scrolls itself to hold its place, which is
 * not the person scrolling away: the anchor counts from where that left it.
 */
export function onAnchorScrolled(anchor: Element, onMove: () => void): () => void {
  let origin = anchor.getBoundingClientRect()
  const sizes = new Map(holders(anchor).map(holder => [holder, [holder.clientWidth, holder.clientHeight]]))
  const scroll = (event: Event) => {
    const scroller = event.target instanceof Document ? event.target.documentElement : event.target
    // Only a scroll of the page or of a container around the anchor can move it.
    if (!(scroller instanceof Element) || !scroller.contains(anchor)) return
    const now = anchor.getBoundingClientRect()
    const [width, height] = sizes.get(scroller) ?? []
    if (width !== scroller.clientWidth || height !== scroller.clientHeight) {
      sizes.set(scroller, [scroller.clientWidth, scroller.clientHeight])
      origin = now
    } else if (Math.abs(now.top - origin.top) >= 1 || Math.abs(now.left - origin.left) >= 1) onMove()
  }
  addEventListener('scroll', scroll, true)
  return () => {
    removeEventListener('scroll', scroll, true)
  }
}

/** Shows or hides an element with the popover attribute, tolerating a call in the state it is already in. */
export function setPopover(element: HTMLElement | null, open: boolean): void {
  if (!element) return
  const shown = element.matches(':popover-open')
  if (open && !shown) element.showPopover()
  else if (!open && shown) element.hidePopover()
}

/**
 * Descendants that Tab reaches, in document order: not disabled, not hidden, and not taken out of the Tab order with
 * tabindex -1 (the items of a menu, the rows of a radio group other than its one tab stop).
 */
export function focusables(container: HTMLElement): HTMLElement[] {
  const selector =
    'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [contenteditable="true"], [tabindex]'
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    element => element.tabIndex >= 0 && element.getClientRects().length > 0,
  )
}

/** The first control a layer should hand focus to on opening: never its close button, which only ends it. */
export function firstMeaningful(container: HTMLElement): HTMLElement | null {
  const controls = Array.from(
    container.querySelectorAll<HTMLElement>(
      '[data-autofocus], a[href], button, input, select, textarea, [contenteditable="true"], [tabindex]:not([tabindex="-1"])',
    ),
  ).filter(element => !element.closest('[data-layer-close]') && !element.matches(':disabled') && element.getClientRects().length > 0)
  return controls.find(element => element.hasAttribute('data-autofocus')) ?? controls[0] ?? null
}
