import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { createBackdropEngine, type BackdropEngine, type BackdropKind, type BackdropStats, type Hole } from './backdrop-engine.ts'
import { captureStill, motionAllowed, watchMotion } from './changes.ts'
import { cx, PHONE_QUERY } from './internal.ts'
import { isLayoutMoving, watchLayoutMoving } from './resize.tsx'
import { streamingInView, watchStreaming } from './stream.ts'

export type { BackdropKind, BackdropStats } from './backdrop-engine.ts'

/** 背景效果: 关, 轻 or 标准. */
export type BackdropLevel = 'off' | 'light' | 'standard'

/** The regions nothing is drawn in: security surfaces always, and regions whose words sit straight on the canvas. */
const HARD_HOLES = '[data-secure]'
const SOFT_HOLES = '[data-backdrop-clear]'
const HOLES = `${HARD_HOLES}, ${SOFT_HOLES}`
const INPUT_EVENTS = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart'] as const
const HOLE_ATTRIBUTES = ['data-secure', 'data-backdrop-clear', 'data-backdrop-hidden', 'data-backdrop-scroll']

interface BatteryLike extends EventTarget {
  charging: boolean
  level: number
}

/**
 * Low power. Where the platform reports its battery: on battery at 20% or less. Where it does not, a phone is taken
 * to be on battery and the layer holds its still frame; a desktop or tablet that reports nothing never pauses for it.
 */
function watchLowPower(report: (low: boolean) => void): () => void {
  const source = navigator as Navigator & { getBattery?: () => Promise<BatteryLike> }
  if (typeof source.getBattery !== 'function') {
    const phone = matchMedia(PHONE_QUERY)
    const read = () => {
      report(phone.matches)
    }
    phone.addEventListener('change', read)
    read()
    return () => {
      phone.removeEventListener('change', read)
    }
  }
  let battery: BatteryLike | null = null
  let stopped = false
  const read = () => {
    if (battery) report(!battery.charging && battery.level <= 0.2)
  }
  void source.getBattery().then(
    found => {
      if (stopped) return
      battery = found
      found.addEventListener('chargingchange', read)
      found.addEventListener('levelchange', read)
      read()
    },
    () => {},
  )
  return () => {
    stopped = true
    battery?.removeEventListener('chargingchange', read)
    battery?.removeEventListener('levelchange', read)
  }
}

/** The background ink of the theme as `r, g, b`, or null where the token is not set: then nothing is drawn. */
function inkOf(element: Element): string | null {
  const ink = getComputedStyle(element).getPropertyValue('--fx-ink').trim()
  // The bundled stylesheet can express the same token in hex.
  const hex = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/iu.exec(ink)
  if (hex)
    return hex
      .slice(1)
      .map(channel => Number.parseInt(channel, 16))
      .join(', ')
  const parts = /(\d+)[,\s]+(\d+)[,\s]+(\d+)/u.exec(ink)
  return parts ? `${parts[1]}, ${parts[2]}, ${parts[3]}` : null
}

/**
 * Whether a node that joined or left the document is, or holds, a region the layer must keep clear. A streaming reply
 * adds text and leaf elements by the hundred: text is never a region, and an element with no element inside holds none.
 */
const holdsHole = (node: Node): boolean =>
  node instanceof Element && (node.matches(HOLES) || (node.firstElementChild !== null && node.querySelector(HOLES) !== null))

/**
 * The background layer: 点阵 (`grid`: a fine dot grid that drifts, with a slow band of light), 粒子 (`field`: points at
 * several depths that drift and twinkle, the near ones linked by thin lines and reaching for the pointer), 01 (`digits`:
 * soft forms of 0s and 1s drifting over a fixed lattice) or 柔光 (`glow`: one faint light), on a single canvas that is
 * its own layer behind the content of the element it is placed in (which gets `ui-backdrop-host`, or any positioned
 * element that isolates its stacking). It is decoration and says nothing by itself. It is given three real states,
 * each also written in the foreground:
 *
 * - `running`: how many sessions the Host reports as running; with more, the field moves a little faster (up to 5),
 *   and with none it comes to rest after a few seconds, unless it is an `ambient` field.
 * - `focus`: the input holds the focus (专注输入); the field gathers round `focusTarget` and everything else quiets.
 * - `resolved`: a decision was just resolved at this point of the window; one ring widens from there. A new `id` is
 *   a new ring.
 *
 * It never draws under or over a security surface (`[data-secure]`), is not rendered inside one, and keeps clear of
 * regions marked `data-backdrop-clear` (words set straight on the canvas), with a feather: 120px for 粒子 and 01 on
 * the start page, 56px otherwise. Where those regions are is measured again whenever they can have moved: a region
 * appears, leaves or changes size, the page scrolls or the window resizes; also while the layer is paused, so a surface
 * that arrives during a stream is cut out of the still frame. It draws at most 30 frames a second (15 for slow drift)
 * with a point count capped by the viewport, and holds one still frame while the tab is hidden or the window is in the
 * background, a reply is streaming in view, motion is reduced (the system's preference or 减弱), the page is frozen
 * for a capture, power is low, or the caller asks (`paused`). `level` off renders nothing.
 */
export function Backdrop({
  kind = 'field',
  level,
  running = 0,
  focus = false,
  focusTarget,
  resolved = null,
  fixed = false,
  ambient = false,
  paused = false,
  className,
  onStats,
}: {
  kind?: BackdropKind
  level: BackdropLevel
  running?: number
  focus?: boolean
  /** The focused input, which the field gathers round; without it, the middle of the layer. */
  focusTarget?: RefObject<Element | null>
  resolved?: { id: string | number; x: number; y: number } | null
  /** Fills the window instead of the element it is placed in. */
  fixed?: boolean
  /** The field keeps drifting slowly while nothing runs: for a page with no text set over it (the start screen). */
  ambient?: boolean
  /** Holds the still frame for a reason of the caller's own (the layer is out of view, the connection is down). */
  paused?: boolean
  className?: string
  /** For measurement and tests: receives a function that reads the engine's counters. */
  onStats?: (read: (() => BackdropStats) | null) => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const engine = useRef<BackdropEngine | null>(null)
  /** Asks for the regions to be measured again, on the next frame. */
  const remeasure = useRef<() => void>(() => {})
  /** Reconciles global listeners and observers whenever caller `paused` toggles. */
  const syncActive = useRef<(nextPaused: boolean) => void>(() => {})
  /** A point of the window in the canvas's own coordinates, whatever scales or moves its ancestors. */
  const toCanvas = useRef<(x: number, y: number) => { x: number; y: number }>((x, y) => ({ x, y }))
  const inputs = useRef({ running, focus, focusTarget, paused })
  useLayoutEffect(() => {
    inputs.current = { running, focus, focusTarget, paused }
  })
  const stats = useRef(onStats)
  useLayoutEffect(() => {
    stats.current = onStats
  })

  useEffect(() => {
    const element = canvas.current
    // Never inside a security surface, whatever a caller passes.
    if (level === 'off' || !element || element.closest('[data-secure]')) return undefined
    const created = createBackdropEngine(element, kind, level, ambient)
    engine.current = created
    created.setRunning(inputs.current.running)
    if (inputs.current.paused) created.pause('caller')
    stats.current?.(() => created.stats())
    const host = element.parentElement
    const regions = new Set<Element>()
    let affectsHoles = new WeakMap<Element, boolean>()
    let frame = 0
    let layoutFrozen = false
    let pendingAfterLayout = false
    let securityBypass = false

    const holdsHardHole = (node: Node): boolean =>
      node instanceof Element && (node.matches(HARD_HOLES) || (node.firstElementChild !== null && node.querySelector(HARD_HOLES) !== null))

    const isHidden = () => element.closest('[hidden]') !== null || (element.clientWidth === 0 && element.clientHeight === 0)
    const sizes = new ResizeObserver(entries => {
      if (inputs.current.paused && isHidden()) return
      if (!securityBypass && (layoutFrozen || isLayoutMoving())) {
        pendingAfterLayout = true
        return
      }
      for (const entry of entries) {
        if (entry.target !== element) continue
        created.resize(entry.contentRect.width, entry.contentRect.height, Math.min(window.devicePixelRatio || 1, 2))
      }
      schedule()
    })

    /**
     * Reads the theme's ink, where the canvas is and what it must keep clear of, once, at the start of a frame. A
     * transformed ancestor scales what the browser reports, so every distance is divided by that scale.
     */
    const measure = () => {
      frame = 0
      if (element.closest('[hidden]') !== null) return
      if (!securityBypass && (layoutFrozen || isLayoutMoving())) {
        pendingAfterLayout = true
        return
      }
      const box = element.getBoundingClientRect()
      if (box.width <= 0 || box.height <= 0) return
      const width = element.clientWidth > 0 ? element.clientWidth : box.width
      const height = element.clientHeight > 0 ? element.clientHeight : box.height
      created.resize(width, height, Math.min(window.devicePixelRatio || 1, 2))
      const sx = element.clientWidth > 0 && box.width > 0 ? box.width / element.clientWidth : 1
      const sy = element.clientHeight > 0 && box.height > 0 ? box.height / element.clientHeight : 1
      const place = (at: DOMRect) => ({
        left: (at.left - box.left) / sx,
        top: (at.top - box.top) / sy,
        right: (at.right - box.left) / sx,
        bottom: (at.bottom - box.top) / sy,
      })
      toCanvas.current = (x, y) => ({ x: (x - box.left) / sx, y: (y - box.top) / sy })
      const style = getComputedStyle(element)
      created.setInk(inkOf(element), style.colorScheme !== 'dark')
      created.setFont(style.getPropertyValue('--mono').trim())
      const holes: Hole[] = []
      const found = new Set<Element>()
      const soft = host?.querySelectorAll(`${SOFT_HOLES}:not(${HARD_HOLES})`) ?? []
      for (const region of [...document.querySelectorAll(HARD_HOLES), ...soft]) {
        if (region.contains(element) || region.closest('[data-backdrop-hidden]')) continue
        const hard = region.matches(HARD_HOLES)
        found.add(region)
        const at = region.getBoundingClientRect()
        if (at.width === 0 || at.height === 0) continue
        if (at.right < box.left || at.left > box.right || at.bottom < box.top || at.top > box.bottom) continue
        holes.push({ ...place(at), hard })
      }
      // A region that grows or shrinks is measured again.
      for (const region of found) if (!regions.has(region)) sizes.observe(region)
      for (const region of regions) if (!found.has(region)) sizes.unobserve(region)
      regions.clear()
      for (const region of found) regions.add(region)
      affectsHoles = new WeakMap()
      created.setHoles(holes)
      if (inputs.current.focus) created.setFocus(place(inputs.current.focusTarget?.current?.getBoundingClientRect() ?? box))
    }
    function schedule(): void {
      if (frame === 0) frame = requestAnimationFrame(measure)
    }
    function scrollMovesHole(scroller: Element): boolean {
      if (scroller.contains(element)) return true
      const focus = inputs.current.focus && inputs.current.focusTarget?.current
      if (focus && scroller.contains(focus)) return true
      for (const region of regions) {
        if (region === scroller) continue
        if (scroller.contains(region)) return true
      }
      // If a scroller holds neither the canvas, nor focus, nor any tracked hole, scrolling it cannot move a hole.
      return false
    }
    function onScroll(event: Event): void {
      if (inputs.current.paused && isHidden()) return
      const target = event.target
      if (!(target instanceof Element)) {
        schedule()
        return
      }
      const movesHole = affectsHoles.get(target) ?? scrollMovesHole(target)
      affectsHoles.set(target, movesHole)
      if (movesHole) schedule()
    }
    remeasure.current = schedule

    // A region that appears, leaves, or is marked later. With a measure already due there is nothing to look for; and
    // a region that leaves is one the last measure found, so what was removed is not searched.
    const marks = new MutationObserver(records => {
      if (inputs.current.paused && isHidden()) return
      // A security surface arriving mid-drag must cut through the backdrop at once, never wait for release.
      if (!securityBypass && (layoutFrozen || isLayoutMoving())) {
        for (const record of records) {
          if ((record.type === 'attributes' && record.attributeName === 'data-secure') || [...record.addedNodes].some(holdsHardHole)) {
            securityBypass = true
            unfreezeLayout(true)
            return
          }
        }
        pendingAfterLayout = true
        return
      }
      if (frame !== 0) return
      let removed = false
      for (const record of records) {
        if (record.type === 'attributes') {
          schedule()
          return
        }
        for (let i = 0; i < record.addedNodes.length; i++) {
          if (holdsHole(record.addedNodes[i]!)) {
            schedule()
            return
          }
        }
        if (record.removedNodes.length > 0) removed = true
      }
      if (!removed) return
      for (const region of regions) {
        if (!region.isConnected) {
          schedule()
          return
        }
      }
    })
    // The field's near points reach for the pointer; it is read as it moves and costs no frame of its own.
    const moved = (event: PointerEvent) => {
      if (inputs.current.paused && isHidden()) return
      if (event.pointerType === 'mouse') created.setPointer(toCanvas.current(event.clientX, event.clientY))
    }
    const left = () => {
      created.setPointer(null)
    }
    // Someone at the window: the drift keeps its full rate (it slows after a while with none).
    const touched = () => {
      if (inputs.current.paused && isHidden()) return
      created.noteInput()
    }

    // The display's pixel ratio changes when the window moves to another screen or the page is zoomed.
    let density: MediaQueryList | undefined
    const densityChanged = () => {
      density?.removeEventListener('change', densityChanged)
      density = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      density.addEventListener('change', densityChanged)
      created.resize(element.clientWidth, element.clientHeight, Math.min(window.devicePixelRatio || 1, 2))
      schedule()
    }

    const gate = (reason: string, held: boolean) => {
      if (held) created.pause(reason)
      else created.resume(reason)
    }
    const hidden = () => {
      gate('hidden', document.visibilityState === 'hidden')
    }
    // A window in the background is not being looked at.
    const blurred = () => {
      gate('blur', true)
    }
    const focused = () => {
      gate('blur', false)
    }
    const motion = () => {
      gate('reduced', !motionAllowed())
      gate('capture', captureStill())
    }
    // A change of theme changes the ink.
    const theme = new MutationObserver(schedule)
    const scheme = matchMedia('(prefers-color-scheme: dark)')

    let interactiveAttached = false
    let observersAttached = false
    let unwatchStream: (() => void) | undefined
    let unwatchMotion: (() => void) | undefined
    let unwatchPower: (() => void) | undefined
    let unwatchLayout: (() => void) | undefined

    const unfreezeLayout = (forceRemeasure = false) => {
      if (!layoutFrozen) return
      layoutFrozen = false
      element.style.removeProperty('width')
      element.style.removeProperty('height')
      gate('layout', false)
      if (pendingAfterLayout || forceRemeasure) {
        pendingAfterLayout = false
        schedule()
      }
    }
    const syncLayoutMoving = () => {
      const moving = isLayoutMoving()
      if (moving) {
        if (layoutFrozen || securityBypass) return
        // Hold the bitmap's current CSS box so resizing the pane clips the backdrop instead of reallocating and
        // redrawing a multi-megapixel Retina canvas on every drag or transition frame.
        const w = element.clientWidth
        const h = element.clientHeight
        if (w > 0 && h > 0) {
          element.style.width = `${w}px`
          element.style.height = `${h}px`
        }
        layoutFrozen = true
        gate('layout', true)
      } else {
        securityBypass = false
        unfreezeLayout()
      }
    }

    const attachInteractive = () => {
      if (interactiveAttached) return
      interactiveAttached = true
      if (kind === 'field') {
        window.addEventListener('pointermove', moved, { passive: true })
        document.documentElement.addEventListener('pointerleave', left)
      }
      for (const type of INPUT_EVENTS) window.addEventListener(type, touched, { capture: true, passive: true })
    }
    const detachInteractive = () => {
      if (!interactiveAttached) return
      interactiveAttached = false
      if (kind === 'field') {
        window.removeEventListener('pointermove', moved)
        document.documentElement.removeEventListener('pointerleave', left)
        created.setPointer(null)
      }
      for (const type of INPUT_EVENTS) window.removeEventListener(type, touched, { capture: true })
    }
    const attachObservers = () => {
      if (observersAttached) return
      observersAttached = true
      sizes.observe(element)
      marks.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: HOLE_ATTRIBUTES })
      window.addEventListener('scroll', onScroll, { capture: true, passive: true })
      window.addEventListener('resize', schedule)
      density = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      density.addEventListener('change', densityChanged)
      document.addEventListener('visibilitychange', hidden)
      hidden()
      window.addEventListener('blur', blurred)
      window.addEventListener('focus', focused)
      gate('blur', !document.hasFocus())
      unwatchStream = watchStreaming(streaming => {
        gate('streaming', streaming)
      })
      gate('streaming', streamingInView())
      unwatchMotion = watchMotion(motion)
      motion()
      theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
      scheme.addEventListener('change', schedule)
      unwatchPower = watchLowPower(low => {
        gate('power', low)
      })
      unwatchLayout = watchLayoutMoving(syncLayoutMoving)
      syncLayoutMoving()
      schedule()
    }
    const detachObservers = () => {
      if (!observersAttached) return
      observersAttached = false
      if (frame !== 0) {
        cancelAnimationFrame(frame)
        frame = 0
      }
      unwatchLayout?.()
      unwatchLayout = undefined
      if (layoutFrozen) {
        layoutFrozen = false
        element.style.removeProperty('width')
        element.style.removeProperty('height')
        gate('layout', false)
      }
      pendingAfterLayout = false
      sizes.disconnect()
      regions.clear()
      affectsHoles = new WeakMap()
      marks.disconnect()
      theme.disconnect()
      scheme.removeEventListener('change', schedule)
      density?.removeEventListener('change', densityChanged)
      density = undefined
      window.removeEventListener('scroll', onScroll, { capture: true })
      window.removeEventListener('resize', schedule)
      window.removeEventListener('blur', blurred)
      window.removeEventListener('focus', focused)
      document.removeEventListener('visibilitychange', hidden)
      unwatchStream?.()
      unwatchStream = undefined
      unwatchMotion?.()
      unwatchMotion = undefined
      unwatchPower?.()
      unwatchPower = undefined
    }

    const reconcile = (nextPaused: boolean) => {
      if (nextPaused) {
        detachInteractive()
        if (isHidden()) detachObservers()
        else attachObservers()
      } else {
        attachObservers()
        attachInteractive()
      }
    }
    syncActive.current = reconcile
    reconcile(inputs.current.paused)

    return () => {
      syncActive.current = () => {}
      detachInteractive()
      detachObservers()
      created.destroy()
      engine.current = null
      remeasure.current = () => {}
      stats.current?.(null)
    }
  }, [kind, level, ambient])

  useEffect(() => {
    engine.current?.setRunning(running)
  }, [running])

  useEffect(() => {
    syncActive.current(paused)
    if (paused) engine.current?.pause('caller')
    else {
      remeasure.current()
      engine.current?.resume('caller')
    }
  }, [paused])

  useEffect(() => {
    if (!focus) engine.current?.setFocus(null)
    // Where the input is gets read on the next frame, never inside the keystroke that moved the focus.
    else remeasure.current()
  }, [focus, focusTarget])

  // Only a new id is a new ring: the point is read when the id changes.
  const ring = resolved?.id
  const point = useRef(resolved)
  useLayoutEffect(() => {
    point.current = resolved
  })
  useEffect(() => {
    const at = point.current
    if (ring === undefined || !at) return
    const { x, y } = toCanvas.current(at.x, at.y)
    engine.current?.ripple(x, y)
  }, [ring])

  if (level === 'off') return null
  return (
    <canvas ref={canvas} className={cx('ui-backdrop', className)} data-kind={kind} data-fixed={fixed ? '' : undefined} aria-hidden="true" />
  )
}
