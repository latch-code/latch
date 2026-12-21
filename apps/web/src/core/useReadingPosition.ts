import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent, PointerEvent, TouchEvent, WheelEvent } from 'react'

type Mode = 'follow' | 'read'
export interface ReadingAnchor {
  messageId: string
  offset: number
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
  anchor(): ReadingAnchor | null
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
    this.inputUntil = this.now() + 700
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

  /**
   * Older rows are about to go in above what is read (docs/STREAMING.md#分段读取历史): the row now at the top keeps its
   * place on the screen, mid-scroll too, where the browser's own scroll anchoring may not hold it.
   */
  holdAnchor(viewport: ReadingViewport): void {
    const position = this.position
    if (!this.ready || !position || position.mode !== 'read') return
    position.anchor = viewport.anchor() ?? position.anchor
    position.pin = null
    this.expectingPrepend = true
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
   * elsewhere, above the viewport for a place inside a tall row.
   */
  reveal(messageId: string, viewport: ReadingViewport | null, offset: number = REVEAL_MARGIN, hold = false): void {
    const position = this.position
    if (!position) return
    const anchor = { messageId, offset }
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

/**
 * Resolves a marked message ID to the first on-screen element at or after it. Rows folded inside a closed `<Collapse>`
 * map to their visible disclosure toggle; rows whose turn is still windowed out behind a `.turn-slot` wait for that
 * turn to mount instead of jumping ahead to a later turn.
 */
function resolveMarkTarget(
  content: HTMLElement,
  ids: readonly string[],
  target: string,
): { messageId: string; element: HTMLElement } | null {
  const direct = content.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(target)}"]`)
  if (direct) {
    const element = visibleMessageTarget(direct)
    if (element) return { messageId: target, element }
  }
  if (!isAfterLastTurnSlot(content, ids, target)) return null
  for (let index = ids.indexOf(target); index >= 0 && index < ids.length; index++) {
    const messageId = ids[index]!
    const raw = content.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`)
    if (!raw) continue
    const element = visibleMessageTarget(raw)
    if (element) return { messageId, element }
  }
  return null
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
  const observedSize = useRef<{ container: HTMLDivElement; content: HTMLDivElement } | null>(null)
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
      anchor: () => {
        const container = containerRef.current
        const content = contentRef.current
        if (!container || !content) return null
        const top = container.getBoundingClientRect().top + container.clientTop
        const bottom = top + container.clientHeight
        // A turn's box can be measured while its content is skipped. Reading a far message forces that content to lay out.
        const turns = content.querySelectorAll('[data-turn]')
        // Turns appear in vertical order, including those whose content the browser has skipped.
        let first = 0
        let end = turns.length
        while (first < end) {
          const middle = Math.floor((first + end) / 2)
          if (turns[middle]!.getBoundingClientRect().bottom <= top) first = middle + 1
          else end = middle
        }
        for (let index = first; index < turns.length; index++) {
          const turn = turns[index]!
          const bounds = turn.getBoundingClientRect()
          if (bounds.top >= bottom) break
          if (bounds.bottom <= top) continue
          for (const message of turn.querySelectorAll<HTMLElement>('[data-message-id]')) {
            if (outermostCollapsed(message)) continue
            const rect = message.getBoundingClientRect()
            // Measuring a row can lay out its turn. The row only counts where the turn actually reaches the view.
            if (rect.height > 0 && rect.bottom > top && rect.top < bottom && turn.getBoundingClientRect().bottom > top) {
              return { messageId: message.dataset.messageId!, offset: rect.top - top }
            }
          }
        }
        return null
      },
      positionFor: anchor => {
        const container = containerRef.current
        const content = contentRef.current
        if (!container || !content) return null
        const raw = content.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchor.messageId)}"]`)
        const message = raw ? visibleMessageTarget(raw) : null
        if (!message) return null
        draw(message, message.getBoundingClientRect().top - anchor.offset + container.clientHeight)
        return (
          container.scrollTop
          + message.getBoundingClientRect().top
          - container.getBoundingClientRect().top
          - container.clientTop
          - anchor.offset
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
    const observer = new ResizeObserver(() => {
      if (containerRef.current !== container || contentRef.current !== content) return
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
    observedSize.current = { container, content }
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
      onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
        const target = event.target
        if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]')) return
        if (event.key === ' ' && target instanceof Element && target.closest('button, a')) return
        const upward = ['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)
        const downward = ['ArrowDown', 'PageDown', 'End'].includes(event.key) || (event.key === ' ' && !event.shiftKey)
        if ((upward || downward) && !nestedScrollerConsumes(target, event.currentTarget, upward ? -1 : 1))
          controller.input(upward ? -1 : 1, viewport)
      },
    }),
    [controller, viewport],
  )

  const jumpToLatest = useCallback(() => controller.jumpToLatest(viewport), [controller, viewport])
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
    (messageId: string, offset?: number, hold?: boolean) => {
      controller.reveal(messageId, viewport, offset, hold)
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
    isFollowing,
    following,
    jumpToLatest,
    holdAnchor,
    reveal,
    show,
    page,
    handlers,
    getReadingMessageId: controller.getReadingMessageId,
    subscribeToReadingAnchor: controller.subscribeToReadingAnchor,
  }
}

/** Space kept above the 新 divider when the reader lands at it. */
const MARK_MARGIN = 48

/**
 * Where what arrived while the reader was away begins, per session and in memory only. The end counts as seen while the
 * reader is present (the page visible, connected and showing the session's live record) and following it. Coming back
 * (shown again, reconnected, or the session opened again) marks the first row after the last one seen, decided once from
 * the rows held then: the page reports itself connected only once the reconnect's record is in. A reader who was
 * following lands at the mark, any other keeps their place.
 */
export class NewContentMark {
  private readonly seen = new Map<string, string>()
  private sessionId: string | null = null
  private present = false
  /** The first row that came while the reader was away, while it is marked. */
  messageId: string | null = null

  /** Takes what the reader has now; returns the row to land at, once, when one who was following came back to new rows. */
  update(sessionId: string | null, ids: readonly string[], present: boolean, following: boolean): string | null {
    if (sessionId !== this.sessionId) {
      this.sessionId = sessionId
      this.present = false
      this.clear()
    }
    if (sessionId === null) return null
    const back = present && !this.present
    this.present = present
    const seen = this.seen.get(sessionId)
    let land: string | null = null
    if (back && seen !== undefined) {
      // The row last seen is gone (the record was read anew without it): nothing tells what is new.
      const index = ids.indexOf(seen)
      if (index >= 0 && index < ids.length - 1) {
        this.messageId = ids[index + 1]!
        if (following) land = this.messageId
      }
    }
    if (present && following && ids.length > 0) {
      this.seen.delete(sessionId)
      this.seen.set(sessionId, ids.at(-1)!)
      if (this.seen.size > 100) this.seen.delete(this.seen.keys().next().value!)
    }
    return land
  }

  clear(): void {
    this.messageId = null
  }
}

interface MarkReading {
  containerRef: { current: HTMLDivElement | null }
  contentRef: { current: HTMLDivElement | null }
  isFollowing: boolean
  /** Whether the reader follows the latest now, as the controller knows it (the state can be a render behind). */
  following(): boolean
  reveal(messageId: string, offset?: number, hold?: boolean): void
}

/**
 * The 新 divider of the open session (`NewContentMark`): the row it sits above and its top from the start of the
 * transcript's content box (inside its padding). It goes when the reader sends (`sending` changes to a request) or
 * scrolls past it.
 */
export function useNewContentMark(
  reading: MarkReading,
  { sessionId, ids, present, sending }: { sessionId: string | null; ids: readonly string[]; present: boolean; sending: string },
): { messageId: string; top: number } | null {
  const markRef = useRef<NewContentMark | null>(null)
  markRef.current ??= new NewContentMark()
  const mark = markRef.current
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible')
  const [shown, setShown] = useState<{ messageId: string; top: number } | null>(null)
  const { containerRef, contentRef, isFollowing, following, reveal } = reading
  useEffect(() => {
    const changed = () => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', changed)
    return () => document.removeEventListener('visibilitychange', changed)
  }, [])
  const lastSending = useRef(sending)
  useLayoutEffect(() => {
    if (sending !== lastSending.current) {
      lastSending.current = sending
      if (sending !== '') mark.clear()
    }
    const land = mark.update(sessionId, ids, present && visible, following())
    if (land !== null) {
      const content = contentRef.current
      const resolved = content ? resolveMarkTarget(content, ids, land) : null
      reveal(resolved?.messageId ?? land, MARK_MARGIN, true)
    }
    const place = () => {
      const content = contentRef.current
      const target = mark.messageId
      if (!content || target === null) return setShown(null)
      const resolved = resolveMarkTarget(content, ids, target)
      if (!resolved) return setShown(null)
      const contentRect = content.getBoundingClientRect()
      const paddingTop = parseFloat(getComputedStyle(content).paddingTop) || 0
      let rawTop = resolved.element.getBoundingClientRect().top - contentRect.top - paddingTop
      // While an enclosing Collapse is mid-transition (`0fr -> 1fr`, before `data-settled`), its inner row can still
      // report a coordinate below the clipped collapse bottom; clamp to the visible box so `.new-mark` never inflates
      // `.transcript.scrollHeight`.
      const opening = resolved.element.closest<HTMLElement>('.ui-collapse[data-state="open"]:not([data-settled])')
      if (opening) {
        const openingBottom = opening.getBoundingClientRect().bottom - contentRect.top - paddingTop
        if (rawTop > openingBottom) rawTop = openingBottom
      }
      const maxTop = Math.max(0, contentRect.height - paddingTop)
      const top = Number.isFinite(rawTop) ? Math.max(0, Math.min(rawTop, maxTop)) : 0
      setShown(previous => (previous?.messageId === target && Math.abs(previous.top - top) < 0.5 ? previous : { messageId: target, top }))
    }
    place()
    const content = contentRef.current
    const container = containerRef.current
    if (mark.messageId === null || !content || !container) return
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    observer?.observe(content)
    // Scrolled past: the divider has gone above the top of the view.
    const scrolled = () => {
      const target = mark.messageId
      const resolved = target === null ? null : resolveMarkTarget(content, ids, target)
      if (!resolved) return
      if (resolved.element.getBoundingClientRect().bottom < container.getBoundingClientRect().top + container.clientTop) {
        mark.clear()
        setShown(null)
      }
    }
    container.addEventListener('scroll', scrolled, { passive: true })
    return () => {
      observer?.disconnect()
      container.removeEventListener('scroll', scrolled)
    }
  }, [mark, sessionId, ids, present, visible, isFollowing, following, sending, reveal, containerRef, contentRef])
  return shown
}
