import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FocusEvent, KeyboardEvent, MouseEvent, PointerEvent, TouchEvent, WheelEvent } from 'react'
import { isLayoutMoving, isWidthDragging, isWidthResizing, watchLayoutMoving, watchSecureArrival } from './layoutMotion.ts'
import { usePageVisible } from './attend.ts'

type Mode = 'follow' | 'read'
export interface ReadingAnchor {
  messageId: string
  offset: number
  /** During a width change, lines above the viewport can rewrap inside the very same reply. */
  block?: { index: number; offset: number }
  /** Anchored to the in-flow `[data-new-mark]` divider rather than the row underneath it. */
  mark?: boolean
}
export interface DisclosurePin {
  position(): number | null
  /**
   * Present when expanding a trailing disclosure from `follow`: keeps following the bottom until
   * scrolling there would push the clicked header past this scrollTop, then pins there in `read`.
   */
  followLimit?(): number | null
  /** Pin callback used once `followLimit` hands off to `read`, independent of open-transition settlement. */
  followPin?(): number | null
}
export interface ViewportGeometry {
  top: number
  height: number
  extent: number
}
export interface ReadingViewport {
  measure(): ViewportGeometry
  anchor(withinReply?: boolean): ReadingAnchor | null
  positionFor(anchor: ReadingAnchor): number | null
  write(top: number): void
}
interface Position {
  mode: Mode
  top: number
  anchor: ReadingAnchor | null
  heldFromFollow?: boolean
  closingFromFollow?: boolean
  openingUntil?: number
  pin?: { pin: DisclosurePin; until: number } | null
}
const bottom = (geometry: ViewportGeometry) => Math.max(0, geometry.extent - geometry.height)
const close = (left: number, right: number) => Math.abs(left - right) < 0.75
/** Space kept above a revealed row so it does not sit under the pane's top edge. */
const REVEAL_MARGIN = 24
/** Top fade clearance kept above a trailing disclosure header before leaving follow. */
const DISCLOSURE_TOP_MARGIN = 16
/** Distance from the content's end within which an expanding disclosure is treated as trailing. */
const TRAILING_DISCLOSURE_MARGIN = 96
/** How much of the viewport one page moves: the rest stays in view, as a browser's own PageUp and PageDown keep it. */
const PAGE_SHARE = 0.875
/** How long after a wheel, a scroll key or a focus move by key a scroll still counts as the reader's own. */
const INPUT_MS = 700

/** Input intent and session positions, independent of React and DOM measurement. */
export class ReadingPositionController {
  private readonly positions = new Map<string, Position>()
  private readonly readingListeners = new Set<() => void>()
  private readingMessageId: string | null = null
  private sessionId: string | null = null
  private ready = false
  private previous: ViewportGeometry | null = null
  private writtenTop: number | null = null
  private inputUntil = 0
  private pointerHeld = false
  private touchHeld = false
  private following = true
  private request: { sessionId: string; messageId?: string } | null = null
  /** The next content commit adds or removes rows above the captured reading anchor. */
  private expectingPrepend = false

  constructor(
    private readonly changed: (following: boolean) => void = () => {},
    private readonly now = () => performance.now(),
  ) {}

  get isFollowing(): boolean {
    return this.following
  }
  /** A returning transcript asks for its own anchor before its first layout; the rail reads the current one. */
  readonly getReadingMessageId = (sessionId?: string): string | null => {
    if (sessionId === undefined) return this.readingMessageId
    const position = this.positions.get(sessionId)
    return position?.mode === 'read' ? (position.anchor?.messageId ?? null) : null
  }
  readonly subscribeToReadingAnchor = (listener: () => void): (() => void) => {
    this.readingListeners.add(listener)
    return () => {
      this.readingListeners.delete(listener)
    }
  }
  private get position(): Position | undefined {
    return this.sessionId === null ? undefined : this.positions.get(this.sessionId)
  }
  private get readerActive(): boolean {
    return this.pointerHeld || this.touchHeld || this.now() < this.inputUntil
  }

  sync(sessionId: string | null, ready: boolean, viewport: ReadingViewport | null, observesSize = false): void {
    const layoutNow = !observesSize || !this.following || sessionId !== this.sessionId || ready !== this.ready
    if (sessionId !== this.sessionId) {
      this.sessionId = sessionId
      this.previous = null
      this.writtenTop = null
      this.clearInput()
      if (this.request?.sessionId !== sessionId) this.request = null
      if (sessionId !== null) {
        const saved = this.positions.get(sessionId) ?? { mode: 'follow', top: 0, anchor: null }
        saved.pin = null
        saved.openingUntil = 0
        saved.closingFromFollow = false
        this.positions.delete(sessionId)
        this.positions.set(sessionId, saved)
        if (this.positions.size > 100) this.positions.delete(this.positions.keys().next().value!)
      }
      this.report(this.position?.mode !== 'read')
    }
    this.ready = ready
    if (viewport && layoutNow) {
      this.layout(viewport, this.expectingPrepend)
      this.expectingPrepend = false
    }
    this.settleRequest(viewport)
  }

  private report(following: boolean): void {
    const messageId = following ? null : (this.position?.anchor?.messageId ?? null)
    if (messageId !== this.readingMessageId) {
      this.readingMessageId = messageId
      for (const listener of this.readingListeners) listener()
    }
    if (this.following === following) return
    this.following = following
    this.changed(following)
  }

  private capture(viewport: ReadingViewport, top = viewport.measure().top): void {
    const position = this.position
    if (!position) return
    position.top = top
    if (position.mode === 'read') position.anchor = viewport.anchor()
    this.report(position.mode === 'follow')
  }

  /** The only path that issues a programmatic scroll write. */
  layout(viewport: ReadingViewport, prepending = false): void {
    const position = this.position
    if (!this.ready || !position) return
    if (this.request && this.request.sessionId === this.sessionId && viewport.measure().height > 0) {
      this.settleRequest(viewport)
      return
    }
    if (position.mode === 'read' && this.readerActive && !prepending) {
      // Do not counteract a drag, touch fling, or wheel sequence during layout.
      // Keep the last accepted scroll measurement until its native event arrives;
      // otherwise a token render can erase the evidence of reaching the bottom.
      this.capture(viewport)
      return
    }
    const now = this.now()
    let pinned: number | null = null
    if (position.pin) {
      if (now > position.pin.until) {
        position.pin = null
      } else if (position.mode === 'follow' && position.pin.pin.followLimit) {
        const current = viewport.measure()
        if (this.previous !== null && !close(current.height, this.previous.height)) {
          // A viewport/composer resize is not disclosure growth; keep following.
          position.pin = null
        } else {
          const limit = position.pin.pin.followLimit()
          if (limit === null) {
            position.pin = null
          } else {
            const end = bottom(current)
            if (end > limit + 4) {
              const pin = position.pin.pin.followPin ?? position.pin.pin.followLimit
              position.mode = 'read'
              position.heldFromFollow = true
              position.openingUntil = 0
              pinned = limit
              position.pin = { pin: { position: pin }, until: position.pin.until }
              this.report(false)
            }
          }
        }
      } else if (position.mode === 'read') {
        pinned = position.pin.pin.position()
      }
    }
    // A disclosure opened on a short page leaves follow only once its growth actually overflows the viewport.
    if (position.mode === 'follow' && position.openingUntil && now <= position.openingUntil && bottom(viewport.measure()) > 1) {
      position.mode = 'read'
      position.heldFromFollow = true
      position.openingUntil = 0
      if (!position.anchor) position.anchor = viewport.anchor()
      this.report(false)
    }
    // Before measuring: finding the anchor can change the extent.
    const anchored = position.mode === 'read' ? (pinned ?? (position.anchor ? viewport.positionFor(position.anchor) : null)) : null
    const geometry = viewport.measure()
    const target = position.mode === 'follow' ? bottom(geometry) : (anchored ?? position.top)
    const bounded = Math.max(0, Math.min(target, bottom(geometry)))
    if (!close(geometry.top, bounded)) {
      viewport.write(bounded)
      this.previous = viewport.measure()
      this.writtenTop = this.previous.top
    } else this.previous = geometry
    if (position.mode === 'read' && position.closingFromFollow && bottom(this.previous) - this.previous.top <= 4) {
      position.mode = 'follow'
      position.anchor = null
      position.heldFromFollow = false
      position.closingFromFollow = false
      position.openingUntil = 0
      position.pin = null
      this.report(true)
      return
    }
    // The anchor stands until the reader moves: what is at the top now may be a turn that has yet to take its height.
    if (anchored === null || pinned !== null) this.capture(viewport, this.previous.top)
    else position.top = this.previous.top
  }

  /**
   * Holds a clicked disclosure's place across its transition so opening never launches its
   * header off the top of a following transcript, while trailing disclosures keep following
   * to the bottom as long as their header stays in view; closing back to the bottom resumes follow.
   */
  disclosure(expanding: boolean, viewport: ReadingViewport, pin?: DisclosurePin): void {
    const position = this.position
    if (!this.ready || !position) return
    this.clearInput()
    const until = this.now() + 600
    if (expanding) {
      position.closingFromFollow = false
      if (position.mode === 'follow') {
        if (pin?.followLimit) {
          position.pin = { pin, until }
          position.openingUntil = 0
          return
        }
        position.pin = pin ? { pin, until } : null
        if (bottom(viewport.measure()) > 1) {
          position.mode = 'read'
          position.heldFromFollow = true
          position.openingUntil = 0
          this.capture(viewport)
        } else {
          position.openingUntil = until
          position.top = viewport.measure().top
        }
        return
      }
      position.pin = pin ? { pin, until } : null
      return
    }
    position.openingUntil = 0
    if (position.heldFromFollow) position.closingFromFollow = true
    position.pin = position.mode === 'read' && pin ? { pin, until } : null
  }

  input(direction: -1 | 0 | 1, viewport: ReadingViewport): void {
    if (!this.ready || !this.position) return
    this.inputUntil = this.now() + INPUT_MS
    this.position.heldFromFollow = false
    this.position.closingFromFollow = false
    this.position.openingUntil = 0
    this.position.pin = null
    // With nothing to scroll, upward intent cannot move away from the latest output.
    if (direction < 0 && this.position.mode === 'follow' && bottom(viewport.measure()) > 1) {
      this.position.mode = 'read'
      this.capture(viewport)
    }
  }

  /** The browser scrolls a place that takes the focus by key into view. The reader went there, so it is not put back. */
  focus(): void {
    if (this.ready && this.position) this.inputUntil = this.now() + INPUT_MS
  }

  /** Prepending history holds the row even mid-scroll. Resizing starts a new gesture and can rewrap that row itself. */
  holdAnchor(viewport: ReadingViewport, reason: 'prepend' | 'resize' = 'prepend'): void {
    const position = this.position
    if (!this.ready || !position || position.mode !== 'read') return
    if (reason === 'resize') this.inputUntil = 0
    position.anchor = viewport.anchor(reason === 'resize') ?? position.anchor
    position.pin = null
    if (reason === 'prepend') this.expectingPrepend = true
  }

  /**
   * One page up or down from outside the scroller (the input's PageUp and PageDown), as the scroller's own keys would
   * go: upwards reads from there, and a page that reaches the bottom follows again.
   */
  page(direction: -1 | 1, viewport: ReadingViewport): void {
    const position = this.position
    if (!this.ready || !position) return
    this.clearInput()
    const geometry = viewport.measure()
    const end = bottom(geometry)
    const target = Math.max(0, Math.min(end, geometry.top + direction * Math.max(geometry.height * PAGE_SHARE, 1)))
    if (direction > 0 && end - target <= 4) {
      this.jumpToLatest(viewport)
      return
    }
    if (direction < 0 && end <= 1) return
    position.mode = 'read'
    position.anchor = null
    position.top = target
    position.heldFromFollow = false
    position.closingFromFollow = false
    position.openingUntil = 0
    position.pin = null
    this.report(false)
    this.layout(viewport)
  }

  pointer(active: boolean): void {
    if (active && (!this.ready || !this.position)) return
    if (active === this.pointerHeld) return
    this.pointerHeld = active
    if (!active) this.inputUntil = this.now() + 100
  }

  touch(active: boolean): void {
    if (active && (!this.ready || !this.position)) return
    if (active === this.touchHeld) return
    this.touchHeld = active
    // Keep the browser's post-touch momentum under reader control.
    if (!active) this.inputUntil = this.now() + 1000
  }

  clearInput(): void {
    this.expectingPrepend = false
    this.pointerHeld = false
    this.touchHeld = false
    this.inputUntil = 0
  }

  scroll(viewport: ReadingViewport): void {
    const position = this.position
    if (!this.ready || !position) return
    const geometry = viewport.measure()
    const previous = this.previous
    this.previous = geometry
    if (this.writtenTop !== null && close(geometry.top, this.writtenTop)) {
      this.writtenTop = null
      return
    }
    this.writtenTop = null
    // Keyboard/composer resizing can clamp scrollTop before ResizeObserver runs.
    const clamped =
      previous !== null && bottom(geometry) < bottom(previous) - 0.75 && close(geometry.top, Math.min(previous.top, bottom(geometry)))
    if (clamped || !this.readerActive) return
    const delta = previous === null ? 0 : geometry.top - previous.top
    position.heldFromFollow = false
    position.closingFromFollow = false
    position.openingUntil = 0
    position.pin = null
    if (delta < -0.75) position.mode = 'read'
    else if (delta > 0.75 && bottom(geometry) - geometry.top <= 4) position.mode = 'follow'
    this.capture(viewport, geometry.top)
  }

  jumpToLatest(viewport: ReadingViewport | null): void {
    const position = this.position
    if (position) {
      position.mode = 'follow'
      position.anchor = null
      position.heldFromFollow = false
      position.closingFromFollow = false
      position.openingUntil = 0
      position.pin = null
    }
    this.clearInput()
    this.report(true)
    if (viewport) this.layout(viewport)
  }

  /**
   * Shows a row, or the latest output when the row is absent, once `sessionId` is
   * on screen and ready. Displaying any other session first drops the request, so
   * neither a late send nor an abandoned approval jump lands on a later visit.
   */
  show(sessionId: string, messageId: string | undefined, viewport: ReadingViewport | null): void {
    this.request = { sessionId, ...(messageId ? { messageId } : {}) }
    this.settleRequest(viewport)
  }

  private settleRequest(viewport: ReadingViewport | null): void {
    const request = this.request
    if (!request || request.sessionId !== this.sessionId || !this.ready || !viewport) return
    // Wait until a hidden container (e.g. returning from AgentsPage) has laid out real viewport height before jumping.
    if (viewport.measure().height <= 0) return
    this.request = null
    if (request.messageId && viewport.positionFor({ messageId: request.messageId, offset: REVEAL_MARGIN }) !== null)
      this.reveal(request.messageId, viewport)
    else this.jumpToLatest(viewport)
  }

  /**
   * Brings a row to the top margin of the viewport, e.g. an approval the reader asked to see. `offset` places its top
   * elsewhere, above the viewport for a place inside a tall row. `mark` lands on the in-flow `[data-new-mark]` divider.
   */
  reveal(messageId: string, viewport: ReadingViewport | null, offset: number = REVEAL_MARGIN, hold = false, mark = false): void {
    const position = this.position
    if (!position) return
    const anchor: ReadingAnchor = mark ? { messageId, offset, mark: true } : { messageId, offset }
    this.clearInput()
    if (this.ready && viewport) {
      const target = viewport.positionFor(anchor)
      if (target === null) return
      // A row already within reach of the bottom is simply the latest content.
      if (!hold && target >= bottom(viewport.measure()) - 4) {
        this.jumpToLatest(viewport)
        return
      }
    }
    position.mode = 'read'
    position.anchor = anchor
    position.heldFromFollow = false
    position.closingFromFollow = false
    position.openingUntil = 0
    position.pin = null
    this.report(false)
    if (viewport) this.layout(viewport)
  }
}

/**
 * Closed `<Collapse>` sections stay mounted under `hidden="until-found"` and `grid-template-rows: 0fr; overflow: clip`.
 * Chromium still returns their unclipped inner rect from `getClientRects()` / `getBoundingClientRect()`, which can sit
 * hundreds of pixels below the collapsed disclosure toggle.
 */
const COLLAPSED_ANCESTOR = '[hidden="until-found"], .ui-collapse:not([data-state="open"])'

function outermostCollapsed(element: Element): HTMLElement | null {
  let outer: HTMLElement | null = null
  let cursor: Element | null = element
  while (cursor) {
    const match: HTMLElement | null = cursor.closest<HTMLElement>(COLLAPSED_ANCESTOR)
    if (!match) break
    const collapse: HTMLElement = match.classList.contains('ui-collapse') ? match : (match.closest<HTMLElement>('.ui-collapse') ?? match)
    outer = collapse
    cursor = collapse.parentElement
  }
  return outer
}

/**
 * The on-screen element representing a `[data-message-id]` row: the row itself when open and laid out, or its
 * outermost closed disclosure header when folded inside a closed `<Collapse>`.
 */
function visibleMessageTarget(element: HTMLElement): HTMLElement | null {
  const collapsed = outermostCollapsed(element)
  if (!collapsed) return element.getClientRects().length > 0 ? element : null
  const header = collapsed.previousElementSibling instanceof HTMLElement ? collapsed.previousElementSibling : collapsed.parentElement
  if (!header || outermostCollapsed(header) || header.getClientRects().length === 0) return null
  return header
}

function isAfterLastTurnSlot(content: HTMLElement, ids: readonly string[], targetId: string): boolean {
  const slots = content.querySelectorAll('.turn-slot')
  if (slots.length === 0) return true
  const lastSlot = slots[slots.length - 1]!
  const targetIndex = ids.indexOf(targetId)
  if (targetIndex < 0) return false
  for (let node = lastSlot.nextElementSibling; node; node = node.nextElementSibling) {
    const firstId = node.querySelector<HTMLElement>('[data-message-id]')?.dataset.messageId
    if (firstId !== undefined) {
      const firstIndex = ids.indexOf(firstId)
      return firstIndex >= 0 && targetIndex >= firstIndex
    }
  }
  return false
}

function resolveStepContainer(content: HTMLElement, ids: readonly string[], targetIndex: number): HTMLElement | null {
  if (targetIndex < 0) return null
  for (const group of content.querySelectorAll<HTMLElement>('[data-step-start][data-step-end]')) {
    const start = ids.indexOf(group.dataset.stepStart!)
    const end = ids.indexOf(group.dataset.stepEnd!)
    if (start >= 0 && end >= start && targetIndex >= start && targetIndex <= end && group.getClientRects().length > 0) return group
  }
  return null
}

function visibleStructuralElement(content: HTMLElement, ids: readonly string[], index: number): HTMLElement | null {
  const messageId = ids[index]
  if (messageId === undefined) return null
  const direct = content.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`)
  if (direct) {
    const subagentGroup = direct.closest<HTMLElement>('.subagent-group')
    if (subagentGroup && subagentGroup.getClientRects().length > 0) return subagentGroup
    const visible = visibleMessageTarget(direct)
    if (visible) return visible
  }
  return resolveStepContainer(content, ids, index)
}

/**
 * Resolves a candidate message ID to the top-level structural element where the in-flow divider will sit, or
 * `'windowed'` when the message belongs to an earlier turn still behind a `.turn-slot`.
 */
function resolveStructuralTarget(content: HTMLElement, ids: readonly string[], target: string): HTMLElement | 'windowed' | null {
  const targetIndex = ids.indexOf(target)
  if (targetIndex < 0) return null
  const exact = visibleStructuralElement(content, ids, targetIndex)
  if (exact) {
    // When the first new row starts an assistant reply directly after a user bubble, the divider sits above `.turn-reply`.
    const previousId = targetIndex > 0 ? ids[targetIndex - 1] : undefined
    if (previousId !== undefined) {
      const previous = content.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(previousId)}"]`)
      if (previous?.classList.contains('message-user')) {
        const reply = exact.closest<HTMLElement>('.turn-reply')
        if (reply && reply.getClientRects().length > 0) return reply
      }
    }
    return exact
  }
  if (!isAfterLastTurnSlot(content, ids, target)) return 'windowed'
  for (let index = targetIndex + 1; index < ids.length; index++) {
    const hit = visibleStructuralElement(content, ids, index)
    if (hit) return hit
  }
  return null
}

/** Top fade clearance of `.transcript` (layout.css mask-image: 16px). */
const OVERFLOW_CLEARANCE = 16

/**
 * True only when scrolling to the bottom would push the start of the new content above (or into) the top fade of the
 * viewport, so landing at the divider actually saves the reader from missing the beginning.
 */
function overflowsViewport(container: HTMLElement, content: HTMLElement, ids: readonly string[], target: string): boolean {
  if (container.clientHeight <= 0) return false
  const resolved = resolveStructuralTarget(content, ids, target)
  if (resolved === null) return false
  if (resolved === 'windowed') return true
  const containerRect = container.getBoundingClientRect()
  const elementRect = resolved.getBoundingClientRect()
  const targetContentTop = container.scrollTop + elementRect.top - containerRect.top - container.clientTop
  const scrollBottom = Math.max(0, container.scrollHeight - container.clientHeight)
  return targetContentTop - scrollBottom < OVERFLOW_CLEARANCE
}

function disclosureCollapse(toggle: HTMLElement): Element | null {
  if (toggle.nextElementSibling?.classList.contains('ui-collapse')) return toggle.nextElementSibling
  if (toggle.parentElement?.nextElementSibling?.classList.contains('ui-collapse')) return toggle.parentElement.nextElementSibling
  return null
}

function nestedScrollerConsumes(target: EventTarget | null, container: HTMLElement, direction: number): boolean {
  for (let element = target instanceof Element ? target : null; element && element !== container; element = element.parentElement) {
    if (!(element instanceof HTMLElement)) continue
    const style = getComputedStyle(element)
    if (!/(auto|scroll)/.test(style.overflowY)) continue
    const extent = element.scrollHeight - element.clientHeight
    if (extent <= 1) continue
    // Live output uses column-reverse: scrollTop is zero at the bottom and negative above it.
    const top = style.flexDirection === 'column-reverse' ? extent + element.scrollTop : element.scrollTop
    if (direction < 0 ? top > 1 : top < extent - 1) return true
  }
  return false
}

/** Turns and the blocks within a reply are in vertical order. Avoid laying out every preceding item. */
function firstVisibleIndex(items: ArrayLike<Element>, top: number): number {
  let first = 0
  let end = items.length
  while (first < end) {
    const middle = Math.floor((first + end) / 2)
    if (items[middle]!.getBoundingClientRect().bottom <= top) first = middle + 1
    else end = middle
  }
  return first
}

function replyBlock(message: HTMLElement, top: number, bottom: number) {
  const blocks = message.querySelector('.message-content')?.children
  if (!blocks) return
  const start = top + OVERFLOW_CLEARANCE
  const index = firstVisibleIndex(blocks, start)
  const rect = blocks[index]?.getBoundingClientRect()
  if (!rect || rect.height === 0 || rect.top >= bottom) return
  // A clipped paragraph may lose its last line. Prefer the first start below the fade if one is in view.
  if (rect.top < start) {
    const next = blocks[index + 1]?.getBoundingClientRect()
    if (next && next.height > 0 && next.top < bottom) return { index: index + 1, offset: next.top - top }
  }
  return { index, offset: rect.top - top }
}

/** Attach containerRef/handlers to the scroller; contentRef to its content wrapper. */
export function useReadingPosition({
  sessionId,
  ready,
  contentVersion,
}: {
  sessionId: string | null
  ready: boolean
  contentVersion: string | number
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const observedSize = useRef<{ container: HTMLDivElement; content: HTMLDivElement; visible: boolean } | null>(null)
  const hasObservedViewport = useCallback(() => {
    const observed = observedSize.current
    return !!observed?.visible && observed.container === containerRef.current && observed.content === contentRef.current
  }, [])
  const [isFollowing, setFollowing] = useState(true)
  const controllerRef = useRef<ReadingPositionController | null>(null)
  if (controllerRef.current === null) controllerRef.current = new ReadingPositionController(setFollowing)
  const controller = controllerRef.current
  const touchY = useRef<number | null>(null)
  const observerState = useRef({ active: false, needsDraw: false })

  const viewport = useMemo<ReadingViewport>(() => {
    let drawn: Element[] = []
    /**
     * A far turn is a placeholder of a guessed height, so nothing measured through it holds. Draws the row's turn and the
     * turns under it that the view would show, which also makes the extent true where the view is about to be.
     */
    const draw = (row: Element, viewBottom: number) => {
      const next: Element[] = []
      let needsMutation = false
      for (let turn = row.closest('[data-turn]'); turn; turn = turn.nextElementSibling) {
        if (!turn.hasAttribute('data-drawn')) {
          if (observerState.current.active) needsMutation = true
          else turn.setAttribute('data-drawn', '')
        }
        next.push(turn)
        if (turn.getBoundingClientRect().bottom >= viewBottom) break
      }
      for (const turn of drawn) {
        if (!next.includes(turn)) {
          if (observerState.current.active) needsMutation = true
          else turn.removeAttribute('data-drawn')
        }
      }
      if (observerState.current.active) {
        if (needsMutation) observerState.current.needsDraw = true
        return
      }
      drawn = next
    }
    return {
      measure: () => {
        const element = containerRef.current
        return { top: element?.scrollTop ?? 0, height: element?.clientHeight ?? 0, extent: element?.scrollHeight ?? 0 }
      },
      anchor: withinReply => {
        const container = containerRef.current
        const content = contentRef.current
        if (!container || !content) return null
        const top = container.getBoundingClientRect().top + container.clientTop
        const bottom = top + container.clientHeight
        // A turn's box can be measured while its content is skipped. Reading a far message forces that content to lay out.
        const turns = content.querySelectorAll('[data-turn]')
        for (let index = firstVisibleIndex(turns, top); index < turns.length; index++) {
          const turn = turns[index]!
          const bounds = turn.getBoundingClientRect()
          if (bounds.top >= bottom) break
          if (bounds.bottom <= top) continue
          for (const message of turn.querySelectorAll<HTMLElement>('[data-message-id]')) {
            if (outermostCollapsed(message)) continue
            const rect = message.getBoundingClientRect()
            // Measuring a row can lay out its turn. The row only counts where the turn actually reaches the view.
            if (rect.height > 0 && rect.bottom > top && rect.top < bottom && turn.getBoundingClientRect().bottom > top) {
              const anchor: ReadingAnchor = { messageId: message.dataset.messageId!, offset: rect.top - top }
              if (withinReply && rect.top < top && message.classList.contains('message-assistant')) {
                const block = replyBlock(message, top, bottom)
                if (block) anchor.block = block
              }
              return anchor
            }
          }
        }
        return null
      },
      positionFor: anchor => {
        const container = containerRef.current
        const content = contentRef.current
        if (!container || !content) return null
        const divider = anchor.mark ? content.querySelector<HTMLElement>(`[data-new-mark="${CSS.escape(anchor.messageId)}"]`) : null
        let message: HTMLElement | null = null
        if (divider && divider.getClientRects().length > 0) {
          message = divider
        } else {
          const raw = content.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchor.messageId)}"]`)
          message = raw ? visibleMessageTarget(raw) : null
        }
        if (!message) return null
        let target: Element = message
        let offset = anchor.offset
        if (anchor.block && message.classList.contains('message-assistant')) {
          const block = message.querySelector('.message-content')?.children[anchor.block.index]
          if (block && block.getClientRects().length) {
            target = block
            offset = anchor.block.offset
          }
        }
        draw(message, target.getBoundingClientRect().top - offset + container.clientHeight)
        return (
          container.scrollTop + target.getBoundingClientRect().top - container.getBoundingClientRect().top - container.clientTop - offset
        )
      },
      write: top => {
        if (containerRef.current) containerRef.current.scrollTop = top
      },
    }
  }, [])

  useLayoutEffect(() => {
    const container = containerRef.current
    const content = contentRef.current
    const observed = observedSize.current
    // Only the already observed viewport can follow after browser layout. Restoring a reader still applies at commit.
    const observesSize = observed !== null && observed.container === container && observed.content === content
    controller.sync(sessionId, ready, container && content ? viewport : null, observesSize)
  }, [controller, sessionId, ready, contentVersion, viewport])

  useEffect(() => {
    const container = containerRef.current
    const content = contentRef.current
    if (!container || !content || typeof ResizeObserver === 'undefined') return
    let frame: number | null = null
    let lastContainerHeight = -1
    let lastContentHeight = -1
    const observed = { container, content, visible: false }
    const observer = new ResizeObserver(entries => {
      if (observedSize.current !== observed || containerRef.current !== container || contentRef.current !== content) return
      let containerHeight = lastContainerHeight
      let contentHeight = lastContentHeight
      for (const entry of entries) {
        if (entry.target === container) {
          containerHeight = entry.contentRect.height
          observed.visible = containerHeight > 0
        } else if (entry.target === content) {
          contentHeight = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
        }
      }
      // While the transcript width is held during a width drag or pane transition, width-only resizes of the outer
      // scroller do not change line breaks or vertical geometry; skip anchor layout reads until height changes or release.
      const heightSteady =
        lastContainerHeight >= 0
        && lastContentHeight >= 0
        && Math.abs(containerHeight - lastContainerHeight) < 0.5
        && Math.abs(contentHeight - lastContentHeight) < 0.5
      lastContainerHeight = containerHeight
      lastContentHeight = contentHeight
      if (heightSteady && content.hasAttribute('data-hold-width') && isWidthResizing()) return
      // Write scrollTop before this paint: scrollTop alone never resizes either box, which prevents 1-frame oscillation.
      observerState.current.active = true
      observerState.current.needsDraw = false
      try {
        controller.layout(viewport)
      } finally {
        observerState.current.active = false
      }
      // Materialising a skipped turn mutates data-drawn and resizes content, so defer only that pass to the next frame.
      if (!observerState.current.needsDraw || frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        if (containerRef.current === container && contentRef.current === content && !controller.isFollowing) controller.layout(viewport)
      })
    })
    observer.observe(container)
    observer.observe(content, { box: 'border-box' })
    observedSize.current = observed
    return () => {
      observedSize.current = null
      observer.disconnect()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [controller, sessionId, ready, viewport])

  useEffect(() => {
    const releasePointer = () => controller.pointer(false)
    const releaseTouch = () => {
      touchY.current = null
      controller.touch(false)
    }
    const blur = () => {
      touchY.current = null
      controller.clearInput()
    }
    window.addEventListener('pointerup', releasePointer)
    window.addEventListener('pointercancel', releasePointer)
    window.addEventListener('touchend', releaseTouch)
    window.addEventListener('touchcancel', releaseTouch)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('pointerup', releasePointer)
      window.removeEventListener('pointercancel', releasePointer)
      window.removeEventListener('touchend', releaseTouch)
      window.removeEventListener('touchcancel', releaseTouch)
      window.removeEventListener('blur', blur)
    }
  }, [controller])

  const handlers = useMemo(
    () => ({
      onScroll: () => controller.scroll(viewport),
      onClickCapture: (event: MouseEvent<HTMLDivElement>) => {
        if (event.defaultPrevented || event.button !== 0) return
        const container = event.currentTarget
        const toggle = event.target instanceof Element ? event.target.closest<HTMLElement>('button[aria-expanded], summary') : null
        if (!toggle || !container.contains(toggle) || toggle.hasAttribute('aria-haspopup')) return
        const expanding =
          toggle.tagName === 'SUMMARY' ? !toggle.closest('details')?.hasAttribute('open') : toggle.getAttribute('aria-expanded') === 'false'
        const containerTop = container.getBoundingClientRect().top + container.clientTop
        const footerBox = toggle.matches('.tool-output-more, .message-code-expand, .user-bubble-more')
          ? toggle.closest<HTMLElement>('.tool-output-box, .message-code, .user-bubble')
          : null
        const anchorElement = footerBox && (expanding || footerBox.getBoundingClientRect().top - containerTop >= 0) ? footerBox : toggle
        const anchorOffset = anchorElement.getBoundingClientRect().top - containerTop
        const pinOffset = (offset: number) => () => {
          if (!anchorElement.isConnected || anchorElement.getClientRects().length === 0) return null
          return (
            container.scrollTop
            + anchorElement.getBoundingClientRect().top
            - container.getBoundingClientRect().top
            - container.clientTop
            - offset
          )
        }
        const content = contentRef.current
        let trailing = false
        if (expanding && !footerBox && content) {
          const contentBottom = content.getBoundingClientRect().bottom - (parseFloat(getComputedStyle(content).paddingBottom) || 0)
          trailing = contentBottom - toggle.getBoundingClientRect().bottom <= TRAILING_DISCLOSURE_MARGIN
        }
        const collapse = trailing ? disclosureCollapse(toggle) : null
        const pinTop = trailing ? pinOffset(Math.min(anchorOffset, DISCLOSURE_TOP_MARGIN)) : undefined
        controller.disclosure(expanding, viewport, {
          position: pinOffset(anchorOffset),
          ...(pinTop
            ? {
                followLimit: () => (collapse?.hasAttribute('data-settled') ? null : pinTop()),
                followPin: pinTop,
              }
            : {}),
        })
      },
      onWheel: (event: WheelEvent<HTMLDivElement>) => {
        if (event.defaultPrevented || event.deltaY === 0 || event.ctrlKey) return
        if (!nestedScrollerConsumes(event.target, event.currentTarget, event.deltaY)) controller.input(event.deltaY < 0 ? -1 : 1, viewport)
      },
      onTouchStart: (event: TouchEvent<HTMLDivElement>) => {
        touchY.current = event.touches[0]?.clientY ?? null
        controller.touch(true)
      },
      onTouchMove: (event: TouchEvent<HTMLDivElement>) => {
        const next = event.touches[0]?.clientY
        if (next === undefined || touchY.current === null) return
        const direction = touchY.current - next
        touchY.current = next
        if (Math.abs(direction) > 1 && !nestedScrollerConsumes(event.target, event.currentTarget, direction))
          controller.input(direction < 0 ? -1 : 1, viewport)
      },
      onTouchEnd: () => {
        touchY.current = null
        controller.touch(false)
      },
      onTouchCancel: () => {
        touchY.current = null
        controller.touch(false)
      },
      onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0 || event.pointerType === 'touch') return
        const container = event.currentTarget
        const rect = container.getBoundingClientRect()
        const onScrollbar = event.clientX >= rect.left + container.clientLeft + container.clientWidth
        if (event.target === container || onScrollbar) controller.pointer(true)
      },
      onPointerUp: () => controller.pointer(false),
      onPointerCancel: () => controller.pointer(false),
      onFocus: (event: FocusEvent<HTMLDivElement>) => {
        if (event.target.matches(':focus-visible')) controller.focus()
      },
      onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
        const target = event.target
        if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]')) return
        const upward = ['ArrowUp', 'PageUp', 'Home'].includes(event.key)
        const downward = ['ArrowDown', 'PageDown', 'End'].includes(event.key)
        if ((upward || downward) && !nestedScrollerConsumes(target, event.currentTarget, upward ? -1 : 1))
          controller.input(upward ? -1 : 1, viewport)
      },
    }),
    [controller, viewport],
  )

  const holdRef = useRef<{
    count: number
    released: boolean
    content: HTMLElement
    container: HTMLElement | null
    releaseAll: () => void
  } | null>(null)
  const jumpToLatest = useCallback(() => controller.jumpToLatest(viewport), [controller, viewport])
  // Keep the live DOM and its line breaks while any column moves. ResizeObserver aligns the final reflow before paint.
  const holdWidth = useCallback(() => {
    const content = contentRef.current
    if (!content || content.querySelector('[data-secure]')) return undefined
    const existing = holdRef.current
    if (existing && !existing.released && existing.content === content) {
      existing.count += 1
      let active = true
      return () => {
        if (!active) return
        active = false
        if (existing.released) return
        existing.count -= 1
        if (existing.count <= 0) existing.releaseAll()
      }
    }
    const width = content.getBoundingClientRect().width
    if (!width) return undefined
    const container = containerRef.current
    controller.holdAnchor(viewport, 'resize')
    content.dataset.holdWidth = ''
    content.style.width = `${width}px`
    container?.setAttribute('data-holding-width', '')
    let unwatchSecure = () => {}
    const entry = {
      count: 1,
      released: false,
      content,
      container,
      releaseAll: () => {
        if (entry.released) return
        entry.released = true
        unwatchSecure()
        if (holdRef.current === entry) holdRef.current = null
        delete entry.content.dataset.holdWidth
        entry.content.style.removeProperty('width')
        entry.container?.removeAttribute('data-holding-width')
      },
    }
    unwatchSecure = watchSecureArrival(content, entry.releaseAll)
    holdRef.current = entry
    let active = true
    return () => {
      if (!active) return
      active = false
      if (entry.released) return
      entry.count -= 1
      if (entry.count <= 0) entry.releaseAll()
    }
  }, [controller, viewport])

  // Hold transcript DOM width during active pointer drags, while locking the paragraph reading anchor and pausing
  // full-scroller alpha masks across both drags and animated column open/close transitions.
  useEffect(() => {
    let release: (() => void) | undefined
    let widthMoving = false
    const sync = () => {
      containerRef.current?.toggleAttribute('data-pane-moving', isLayoutMoving())
      const nextWidthMoving = isWidthResizing()
      if (nextWidthMoving && !widthMoving && !isWidthDragging() && containerRef.current && contentRef.current) {
        controller.holdAnchor(viewport, 'resize')
      }
      widthMoving = nextWidthMoving
      if (!isWidthDragging()) {
        release?.()
        release = undefined
        return
      }
      if (!release) release = holdWidth()
    }
    const unwatch = watchLayoutMoving(sync)
    sync()
    return () => {
      unwatch()
      release?.()
      containerRef.current?.removeAttribute('data-pane-moving')
    }
  }, [controller, holdWidth, sessionId, viewport])
  const following = useCallback(() => controller.isFollowing, [controller])
  const holdAnchor = useCallback(
    (trimming: boolean) => {
      if (!containerRef.current || !contentRef.current) return null
      controller.holdAnchor(viewport)
      // Following has no saved anchor. On a refresh, only re-read old pages if they actually reach the screen.
      return trimming && controller.isFollowing ? (viewport.anchor()?.messageId ?? null) : null
    },
    [controller, viewport],
  )
  const reveal = useCallback(
    (messageId: string, offset?: number, hold?: boolean, mark?: boolean) => {
      controller.reveal(messageId, viewport, offset, hold, mark)
    },
    [controller, viewport],
  )
  const page = useCallback(
    (direction: -1 | 1) => {
      if (containerRef.current && contentRef.current) controller.page(direction, viewport)
    },
    [controller, viewport],
  )
  const show = useCallback(
    (sessionId: string, messageId?: string) => {
      controller.show(sessionId, messageId, containerRef.current && contentRef.current ? viewport : null)
    },
    [controller, viewport],
  )
  return {
    containerRef,
    contentRef,
    hasObservedViewport,
    isFollowing,
    following,
    jumpToLatest,
    holdWidth,
    holdAnchor,
    reveal,
    show,
    page,
    handlers,
    getReadingMessageId: controller.getReadingMessageId,
    subscribeToReadingAnchor: controller.subscribeToReadingAnchor,
  }
}

/** Space kept above the in-flow 新内容 divider when the reader lands at it. */
const MARK_MARGIN = 24
/** Minimum tab/window hide duration before returning counts as a long absence. */
export const HIDDEN_AWAY_MS = 10_000
/** Minimum disconnect duration before returning counts as a reconnect absence. */
export const RECONNECT_AWAY_MS = 1_000

export interface MarkPresence {
  /** The live confirmed detail for `sessionId` is mounted and ready to show. */
  ready: boolean
  /** Covered by another in-app view (看板 / 我的 Agent / 设置 / 新会话 / 信息页). */
  surfaceAway?: boolean
  /** Tab/window hidden or another desktop computer workspace is active. */
  hidden?: boolean
  /** Host connection is reconnecting or offline. */
  disconnected?: boolean
  /** Host process restarted and the previous instance's transcript is retained. */
  restarted?: boolean
}

export interface NewContentCandidate {
  messageId: string
  /** True when the reader was following before returning and should land at the divider. */
  land: boolean
}

interface AwayState {
  immediate: boolean
  reconnectSince: number | null
  hiddenSince: number | null
}

/**
 * Where what arrived while the reader was away begins, per session and in memory only. Returning qualifies only after
 * switching sessions, switching in-app surfaces, a Host restart, a disconnect lasting at least `RECONNECT_AWAY_MS`, or
 * hiding the page/workspace for at least `HIDDEN_AWAY_MS`. The caller gates acceptance on whether the new content
 * actually overflows the viewport so brief updates stay quietly in follow mode.
 */
export class NewContentMark {
  private readonly seen = new Map<string, string>()
  private sessionId: string | null = null
  private present = false
  private away: AwayState | null = null
  /** The first row that came while the reader was away, once accepted. */
  messageId: string | null = null

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly options: { hiddenAwayMs?: number; reconnectAwayMs?: number } = {},
  ) {}

  private get hiddenAwayMs(): number {
    return this.options.hiddenAwayMs ?? HIDDEN_AWAY_MS
  }

  private get reconnectAwayMs(): number {
    return this.options.reconnectAwayMs ?? RECONNECT_AWAY_MS
  }

  private qualifies(away: AwayState, now: number): boolean {
    return (
      away.immediate
      || (away.reconnectSince !== null && now - away.reconnectSince >= this.reconnectAwayMs)
      || (away.hiddenSince !== null && now - away.hiddenSince >= this.hiddenAwayMs)
    )
  }

  private recordAway(presence: MarkPresence, now: number): void {
    const state = (this.away ??= { immediate: false, reconnectSince: null, hiddenSince: null })
    if (presence.surfaceAway || presence.restarted) state.immediate = true
    if (presence.disconnected) state.reconnectSince ??= now
    else if (state.reconnectSince !== null) {
      if (now - state.reconnectSince >= this.reconnectAwayMs) state.immediate = true
      state.reconnectSince = null
    }
    if (presence.hidden) state.hiddenSince ??= now
    else if (state.hiddenSince !== null) {
      if (now - state.hiddenSince >= this.hiddenAwayMs) state.immediate = true
      state.hiddenSince = null
    }
  }

  /**
   * Advances presence and returns a candidate once when returning from a qualifying absence with new rows.
   * Call `accept` if the candidate overflows the viewport, or `reject` otherwise so `seen` advances cleanly.
   */
  update(sessionId: string | null, ids: readonly string[], presence: MarkPresence, following: boolean): NewContentCandidate | null {
    const now = this.now()
    if (sessionId !== this.sessionId) {
      this.sessionId = sessionId
      this.present = false
      this.away = sessionId !== null && this.seen.has(sessionId) ? { immediate: true, reconnectSince: null, hiddenSince: null } : null
      this.clear()
    }
    if (sessionId === null) return null
    const present = presence.ready && !presence.surfaceAway && !presence.hidden && !presence.disconnected && !presence.restarted
    if (!present) {
      this.present = false
      if (this.seen.has(sessionId)) this.recordAway(presence, now)
      return null
    }
    const back = !this.present
    this.present = true
    const away = this.away
    this.away = null
    const seen = this.seen.get(sessionId)
    if (this.messageId !== null && !ids.includes(this.messageId)) this.clear()
    if (this.messageId === null && back && away !== null && this.qualifies(away, now) && seen !== undefined) {
      // The row last seen is gone (the record was read anew without it): nothing tells what is new.
      const index = ids.indexOf(seen)
      if (index >= 0 && index < ids.length - 1) return { messageId: ids[index + 1]!, land: following }
    }
    if (following && ids.length > 0 && this.messageId === null) this.advanceSeen(sessionId, ids)
    return null
  }

  accept(messageId: string, ids: readonly string[]): void {
    this.messageId = messageId
    if (this.sessionId !== null && ids.length > 0) this.advanceSeen(this.sessionId, ids)
  }

  reject(ids: readonly string[], following: boolean): void {
    if (this.sessionId !== null && following && ids.length > 0 && this.messageId === null) this.advanceSeen(this.sessionId, ids)
  }

  clear(ids?: readonly string[], following = false): void {
    this.messageId = null
    if (this.sessionId !== null && following && ids && ids.length > 0) this.advanceSeen(this.sessionId, ids)
  }

  private advanceSeen(sessionId: string, ids: readonly string[]): void {
    this.seen.delete(sessionId)
    this.seen.set(sessionId, ids.at(-1)!)
    if (this.seen.size > 100) this.seen.delete(this.seen.keys().next().value!)
  }
}

interface MarkReading {
  containerRef: { current: HTMLDivElement | null }
  contentRef: { current: HTMLDivElement | null }
  hasObservedViewport: () => boolean
  isFollowing: boolean
  /** Whether the reader follows the latest now, as the controller knows it (the state can be a render behind). */
  following: () => boolean
  holdAnchor: (trimming: boolean) => string | null
  reveal: (messageId: string, offset?: number, hold?: boolean, mark?: boolean) => void
}

/**
 * The in-flow 新内容 divider's target message ID (`NewContentMark`): shown only when returning from a qualifying
 * absence with more than one viewport of new content. Dismisses when sending, returning to follow (reaching bottom or
 * clicking 回到最新), or scrolling the divider above the top of the viewport.
 */
export function useNewContentMark(
  reading: MarkReading,
  {
    sessionId,
    ids,
    ready,
    surfaceAway = false,
    disconnected = false,
    restarted = false,
    hiddenOverride,
    sending,
    now,
  }: {
    sessionId: string | null
    ids: readonly string[]
    ready: boolean
    surfaceAway?: boolean
    disconnected?: boolean
    restarted?: boolean
    /** Optional test override for page visibility. */
    hiddenOverride?: boolean | undefined
    sending: string
    /** Optional test clock. */
    now?: (() => number) | undefined
  },
): string | null {
  const pageVisible = usePageVisible()
  const hidden = hiddenOverride ?? !pageVisible
  const markRef = useRef<NewContentMark | null>(null)
  markRef.current ??= new NewContentMark(now)
  const mark = markRef.current
  const [shownId, setShownId] = useState<string | null>(null)
  const pendingLand = useRef<string | null>(null)
  const wasFollowing = useRef(reading.isFollowing)
  const { containerRef, contentRef, hasObservedViewport, isFollowing, following, holdAnchor, reveal } = reading
  const lastSending = useRef(sending)

  useLayoutEffect(() => {
    if (sending !== lastSending.current) {
      lastSending.current = sending
      if (sending !== '') {
        pendingLand.current = null
        mark.clear(ids, following())
        if (shownId !== null) setShownId(null)
      }
    }
    const returnedToFollow = !wasFollowing.current && isFollowing
    wasFollowing.current = isFollowing
    if (returnedToFollow && pendingLand.current === null && mark.messageId !== null) {
      mark.clear(ids, true)
      setShownId(null)
    }
    const container = containerRef.current
    const content = contentRef.current
    // A normal append should not force layout between the composer and transcript commits. A new or previously
    // hidden viewport still needs a measurement before the new-content marker can advance.
    const laidOut = ready && container !== null && content !== null && (hasObservedViewport() || container.clientHeight > 0)
    const candidate = mark.update(sessionId, ids, { ready: laidOut, surfaceAway, hidden, disconnected, restarted }, following())
    if (candidate !== null && container && content) {
      if (overflowsViewport(container, content, ids, candidate.messageId)) {
        mark.accept(candidate.messageId, ids)
        pendingLand.current = candidate.land ? candidate.messageId : null
        setShownId(candidate.messageId)
      } else {
        mark.reject(ids, following())
      }
    } else if (mark.messageId !== shownId) {
      if (mark.messageId === null) pendingLand.current = null
      setShownId(mark.messageId)
    }
  }, [
    mark,
    sessionId,
    ids,
    ready,
    surfaceAway,
    hidden,
    disconnected,
    restarted,
    isFollowing,
    following,
    hasObservedViewport,
    sending,
    containerRef,
    contentRef,
    shownId,
  ])

  // Land synchronously before paint once the in-flow divider has committed to the DOM.
  useLayoutEffect(() => {
    const land = pendingLand.current
    if (land === null || land !== shownId) return
    pendingLand.current = null
    reveal(land, MARK_MARGIN, true, true)
  }, [shownId, reveal])

  // Dismiss with zero per-scroll work once the in-flow divider passes above the top of the viewport.
  useEffect(() => {
    if (shownId === null) return
    const container = containerRef.current
    const content = contentRef.current
    if (!container || !content) return
    let intersection: IntersectionObserver | null = null
    let mutation: MutationObserver | null = null
    let scrollCleanup: (() => void) | null = null
    const dismissIfAbove = (bottom: number, height: number, rootTop: number, rootHeight: number) => {
      if (pendingLand.current !== null || height <= 0 || rootHeight <= 0 || bottom >= rootTop) return
      if (mark.messageId !== shownId) return
      // Hold the visible anchor across unmounting the in-flow divider above the viewport so scroll never jumps.
      holdAnchor(false)
      mark.clear()
      setShownId(null)
    }
    const attach = (element: HTMLElement) => {
      if (typeof IntersectionObserver !== 'undefined') {
        intersection = new IntersectionObserver(
          entries => {
            const entry = entries.at(-1)
            if (!entry || entry.isIntersecting) return
            const rootTop = entry.rootBounds?.top ?? container.getBoundingClientRect().top + container.clientTop
            const rootHeight = entry.rootBounds?.height ?? container.clientHeight
            dismissIfAbove(entry.boundingClientRect.bottom, entry.boundingClientRect.height, rootTop, rootHeight)
          },
          { root: container, threshold: 0 },
        )
        intersection.observe(element)
        return
      }
      const onScroll = () => {
        if (!element.isConnected) return
        const rect = element.getBoundingClientRect()
        const root = container.getBoundingClientRect()
        dismissIfAbove(rect.bottom, rect.height, root.top + container.clientTop, container.clientHeight)
      }
      container.addEventListener('scroll', onScroll, { passive: true })
      scrollCleanup = () => container.removeEventListener('scroll', onScroll)
    }
    const find = () => content.querySelector<HTMLElement>(`[data-new-mark="${CSS.escape(shownId)}"]`)
    const initial = find()
    if (initial) {
      attach(initial)
    } else if (typeof MutationObserver !== 'undefined') {
      mutation = new MutationObserver(() => {
        const element = find()
        if (!element) return
        mutation?.disconnect()
        mutation = null
        attach(element)
      })
      mutation.observe(content, { childList: true, subtree: true })
    }
    return () => {
      mutation?.disconnect()
      intersection?.disconnect()
      scrollCleanup?.()
    }
  }, [shownId, mark, containerRef, contentRef, holdAnchor])

  return shownId
}
