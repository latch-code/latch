import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react'
import { createPortal } from 'react-dom'
import { motionAllowed } from './changes.ts'
import { HOLD_MS, HOLD_SLOP, LayerClose, mergeRefs, pinLayer, setPopover } from './internal.ts'
import { EASING, MOTION } from './motion.tsx'
import { isKeyboardFocusVisible, onPointerMoved, pointerStill, watchPointer } from './pointer.ts'

/** Hovering waits this long before a tooltip appears. */
const HOVER_DELAY = 400
/** Time to cross the gap between a preview and its link in either direction. */
const CROSSING_DELAY = 180
/**
 * After a tooltip hides, another one within this window appears at once and glides from where the last one stood:
 * moving along a toolbar carries one tooltip from button to button.
 */
const WARM_WINDOW = 300
const warm = { until: 0, left: 0, top: 0 }
const isWarm = () => performance.now() < warm.until
const markWarm = (element: HTMLElement) => {
  const left = Number.parseFloat(element.style.left)
  const top = Number.parseFloat(element.style.top)
  if (Number.isFinite(left) && Number.isFinite(top)) {
    Object.assign(warm, { until: performance.now() + WARM_WINDOW, left, top })
    return
  }
  const box = element.getBoundingClientRect()
  Object.assign(warm, { until: performance.now() + WARM_WINDOW, left: box.left, top: box.top })
}

/**
 * A tooltip on its trigger, the element just before it: the action's name with its shortcut after it (标签 (⌘X)), or why
 * a disabled control cannot be used. It appears after 400ms of hover with a fade from a scale of .98 (--m-enter), at once on
 * keyboard focus, and when the pointer moves on from a neighbour's tooltip it glides there from where that one stood
 * (--m-micro). Only the pointer's own movement counts as hover: a trigger that scrolls or shifts under a still pointer waits
 * for the pointer to move before its delay starts, and a scroll of anything holding the trigger takes the tooltip away.
 * It goes as soon as the pointer leaves, the trigger is pressed or Escape is pressed. It is inverted (ink
 * on light, a lifted grey on dark), 12/16 with 6px corners, and never takes the pointer. Its text describes the
 * trigger for screen readers unless `describe` is false, as for an icon button whose name is already the same text.
 * Touch has no hover: a press and hold on the trigger shows it (the click that ends the hold does not also press the
 * trigger), and the next touch anywhere or a scroll takes it away. A trigger inside a row whose press and hold opens a
 * menu (`data-context-gesture`) leaves the hold to that menu. The preview variant mounts only while open, outside
 * the trigger's prose, and lets the pointer cross from the trigger to the card.
 */
export function Tooltip({
  content,
  shortcut,
  variant,
  side = variant === 'preview' ? 'bottom' : 'top',
  describe = true,
  anchor: externalAnchor,
  children,
}: {
  /** Nothing to show: the trigger renders alone, in the same place, so adding a tooltip later never remounts it. */
  content: ReactNode | undefined
  shortcut?: string
  /** A read-only card outside the text of its trigger. The child must forward a ref to its HTML element. */
  variant?: 'preview'
  side?: 'top' | 'bottom' | 'right'
  describe?: boolean
  /** An existing DOM trigger managed outside React (such as an atomic editor widget). */
  anchor?: HTMLElement | null
  /** One element; the tooltip listens to it and places itself next to it. */
  children?: ReactElement
}) {
  const active = content !== undefined
  const id = useId()
  const [open, setOpen] = useState(false)
  if (!active && open) setOpen(false)
  const layer = useRef<HTMLSpanElement>(null)
  const preview = variant === 'preview'
  const portaled = preview || externalAnchor !== undefined
  const trigger = useRef<HTMLElement>(null)
  const child = preview && externalAnchor === undefined && isValidElement<{ ref?: Ref<HTMLElement> }>(children) ? children : undefined
  const childRef = child?.props.ref
  const attach = useCallback((node: HTMLElement | null) => mergeRefs(trigger, childRef)(node), [childRef])
  const dismissPreview = useRef<() => void>(undefined)
  const closePreview = useCallback(() => dismissPreview.current?.(), [])
  const dismissTooltip = useRef<() => void>(undefined)
  // Shown because a neighbour's tooltip had just gone: it glides from where that one stood.
  const glide = useRef(false)

  // Shown before it is placed: a hidden popover has no size to measure.
  useLayoutEffect(() => {
    const element = layer.current
    const anchor = externalAnchor ?? (preview ? trigger.current : element?.previousElementSibling)
    const shown = open && active && anchor?.getAttribute('aria-expanded') !== 'true'
    if (shown && !preview) {
      if (dismissCurrentTooltip && dismissCurrentTooltip !== dismissTooltip.current) dismissCurrentTooltip()
      dismissCurrentTooltip = dismissTooltip.current
    }
    setPopover(element, shown)
    if (!shown || !element || !anchor) return undefined
    const selfDismiss = dismissTooltip.current
    const shouldGlide = glide.current
    glide.current = false
    if (shouldGlide) element.dataset.glide = ''
    const unpin = pinLayer(anchor, element, { align: preview ? 'start' : 'center', side, gap: 6, watchContent: preview })
    let anim: Animation | undefined
    if (shouldGlide && motionAllowed() && typeof element.animate === 'function') {
      const nextLeft = Number.parseFloat(element.style.left)
      const nextTop = Number.parseFloat(element.style.top)
      const dx = Number.isFinite(nextLeft) ? warm.left - nextLeft : 0
      const dy = Number.isFinite(nextTop) ? warm.top - nextTop : 0
      if (dx !== 0 || dy !== 0) {
        anim = element.animate([{ transform: `translate3d(${dx}px, ${dy}px, 0)` }, { transform: 'translate3d(0, 0, 0)' }], {
          duration: MOTION.micro,
          easing: EASING.micro,
        })
      }
    }
    return () => {
      if (!preview && dismissCurrentTooltip === selfDismiss) dismissCurrentTooltip = undefined
      anim?.cancel()
      unpin()
      delete element.dataset.glide
    }
  }, [open, active, side, content, shortcut, preview, externalAnchor])

  // A preview only exists while open. Keep any descriptions the trigger already had.
  const described = active && describe && (!portaled || open)
  useLayoutEffect(() => {
    const anchor = externalAnchor ?? (preview ? trigger.current : layer.current?.previousElementSibling)
    if (!described || !anchor) return undefined
    anchor.setAttribute('aria-describedby', [anchor.getAttribute('aria-describedby'), id].filter(Boolean).join(' '))
    return () => {
      const others =
        anchor
          .getAttribute('aria-describedby')
          ?.split(' ')
          .filter(token => token !== id) ?? []
      if (others.length > 0) anchor.setAttribute('aria-describedby', others.join(' '))
      else anchor.removeAttribute('aria-describedby')
    }
  }, [described, id, preview, externalAnchor])

  useLayoutEffect(() => {
    const anchor = externalAnchor ?? trigger.current
    if (!open || !preview || !anchor || !layer.current || !dismissPreview.current) return undefined
    return watchPreview(anchor, layer.current, dismissPreview.current)
  }, [open, preview, externalAnchor])

  useEffect(() => {
    const element = layer.current
    const anchor = externalAnchor ?? (preview ? trigger.current : element?.previousElementSibling)
    if (!active || !(anchor instanceof HTMLElement)) return undefined
    const editableOf = () => anchor.closest<HTMLElement>('[contenteditable="true"]')
    watchPointer()
    let timer: ReturnType<typeof setTimeout> | undefined
    let holdTimer: ReturnType<typeof setTimeout> | undefined
    let start: { x: number; y: number } | null = null
    // Shown by a press and hold: lifting the finger keeps it, and the click that ends the hold is swallowed.
    let held = false
    let engaged = false
    let engagedEditable: HTMLElement | null = null
    let expanded: MutationObserver | undefined
    /** Under the pointer by a scroll or a shift of the page: hover starts with the pointer's next move, if still over it. */
    let stopWaiting: (() => void) | undefined
    const wait = () => {
      stopWaiting?.()
      stopWaiting = onPointerMoved(() => {
        stopWaiting?.()
        stopWaiting = undefined
        if (anchor.matches(':hover')) show(false)
      })
    }
    const stopWait = () => {
      stopWaiting?.()
      stopWaiting = undefined
    }
    const dismissFromEdit = () => {
      held = false
      hide(false)
      if (!anchor.matches(':hover') && document.activeElement !== anchor) disengage()
    }
    const onEditableInput = () => {
      dismissFromEdit()
    }
    const onEditableKey = (event: KeyboardEvent) => {
      if (event.key === 'Shift' || event.key === 'Meta' || event.key === 'Control' || event.key === 'Alt') return
      dismissFromEdit()
    }
    const engage = () => {
      if (engaged) return
      engaged = true
      engagedEditable = editableOf()
      expanded = new MutationObserver(() => {
        if (anchor.getAttribute('aria-expanded') === 'true') hide()
      })
      expanded.observe(anchor, { attributes: true, attributeFilter: ['aria-expanded'] })
      anchor.addEventListener('pointerleave', leave)
      anchor.addEventListener('pointermove', move)
      anchor.addEventListener('pointerup', cancelHold)
      anchor.addEventListener('pointercancel', cancelHold)
      anchor.addEventListener('click', click, true)
      anchor.addEventListener('contextmenu', contextmenu)
      anchor.addEventListener('blur', blur)
      anchor.addEventListener('keydown', key)
      engagedEditable?.addEventListener('input', onEditableInput, true)
      engagedEditable?.addEventListener('keydown', onEditableKey, true)
    }
    const disengage = () => {
      if (!engaged || held || start !== null) return
      engaged = false
      expanded?.disconnect()
      expanded = undefined
      anchor.removeEventListener('pointerleave', leave)
      anchor.removeEventListener('pointermove', move)
      anchor.removeEventListener('pointerup', cancelHold)
      anchor.removeEventListener('pointercancel', cancelHold)
      anchor.removeEventListener('click', click, true)
      anchor.removeEventListener('contextmenu', contextmenu)
      anchor.removeEventListener('blur', blur)
      anchor.removeEventListener('keydown', key)
      engagedEditable?.removeEventListener('input', onEditableInput, true)
      engagedEditable?.removeEventListener('keydown', onEditableKey, true)
      engagedEditable = null
    }
    const show = (immediate: boolean) => {
      clearTimeout(timer)
      if (anchor.getAttribute('aria-expanded') === 'true' || (preview && layer.current)) return
      if (editableOf() && anchor.ownerDocument.querySelector('.ui-suggest:popover-open')) return
      glide.current = !preview && !immediate && isWarm()
      if (immediate || glide.current) setOpen(true)
      else
        timer = setTimeout(() => {
          if (
            anchor.getAttribute('aria-expanded') !== 'true'
            && !(editableOf() && anchor.ownerDocument.querySelector('.ui-suggest:popover-open'))
          )
            setOpen(true)
        }, HOVER_DELAY)
    }
    /** `glideNext`: a neighbour hovered right after takes over from here; not when a scroll moved the trigger away. */
    const hide = (glideNext = true) => {
      clearTimeout(timer)
      const current = layer.current ?? element
      if (glideNext && current?.matches(':popover-open')) markWarm(current)
      setOpen(false)
      stopDismissing()
    }
    // Anything holding the trigger scrolled: the tooltip goes, and the trigger waits for the pointer to move again.
    const scrolled = (event: Event) => {
      if (held || !(event.target instanceof Node) || !event.target.contains(anchor)) return
      hide(false)
      wait()
    }
    const enter = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      engage()
      document.addEventListener('scroll', scrolled, true)
      if (pointerStill(event)) wait()
      else show(false)
    }
    const leave = (event: PointerEvent) => {
      // A finger leaves the trigger as it lifts: a tooltip it held open stays until the next touch.
      if (event.pointerType === 'touch' && held) return
      stopWait()
      document.removeEventListener('scroll', scrolled, true)
      // An open preview stays while moving across to the card, handled by watchPreview.
      if (!preview || !layer.current) hide()
      if (document.activeElement !== anchor) disengage()
    }
    const dismiss = () => {
      held = false
      hide()
      if (!preview || !anchor.matches(':hover')) disengage()
    }
    const outside = (event: Event) => {
      if (
        event.type === 'pointerdown'
        && event.target instanceof Node
        && (anchor.contains(event.target) || layer.current?.contains(event.target))
      )
        return
      dismiss()
    }
    const stopDismissing = () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('scroll', outside, true)
    }
    const cancelHold = () => {
      clearTimeout(holdTimer)
      start = null
      if (!held && document.activeElement !== anchor && !anchor.matches(':hover')) disengage()
    }
    const down = (event: PointerEvent) => {
      hide()
      held = false
      if (event.pointerType === 'mouse' || anchor.closest('[data-context-gesture]')) return
      engage()
      start = { x: event.clientX, y: event.clientY }
      clearTimeout(holdTimer)
      holdTimer = setTimeout(() => {
        held = true
        start = null
        // A held word would otherwise start a text selection under the tooltip.
        window.getSelection()?.removeAllRanges()
        show(true)
        document.addEventListener('pointerdown', outside, true)
        document.addEventListener('scroll', outside, true)
      }, HOLD_MS)
    }
    const move = (event: PointerEvent) => {
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > HOLD_SLOP) cancelHold()
    }
    const click = (event: MouseEvent) => {
      if (!held) return
      held = false
      event.preventDefault()
      event.stopPropagation()
      disengage()
    }
    const contextmenu = (event: MouseEvent) => {
      // A touch browser's own menu for a held trigger would cover the tooltip.
      if (held || start) event.preventDefault()
    }
    const focus = () => {
      if (isKeyboardFocusVisible(anchor)) {
        engage()
        show(true)
        document.addEventListener('pointerdown', outside, true)
      }
    }
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide()
    }
    const blur = () => {
      if (!held) {
        hide()
        if (!anchor.matches(':hover')) disengage()
      }
    }
    dismissTooltip.current = () => hide(false)
    if (preview) dismissPreview.current = dismiss
    anchor.addEventListener('pointerenter', enter)
    anchor.addEventListener('pointerdown', down)
    anchor.addEventListener('focus', focus)
    return () => {
      if (dismissCurrentTooltip === dismissTooltip.current) dismissCurrentTooltip = undefined
      dismissTooltip.current = undefined
      dismissPreview.current = undefined
      held = false
      start = null
      disengage()
      clearTimeout(timer)
      clearTimeout(holdTimer)
      stopDismissing()
      stopWait()
      document.removeEventListener('scroll', scrolled, true)
      anchor.removeEventListener('pointerenter', enter)
      anchor.removeEventListener('pointerdown', down)
      anchor.removeEventListener('focus', focus)
    }
  }, [active, preview, externalAnchor])

  const surface = active && (!portaled || open) && (
    <span ref={layer} id={id} popover="manual" role="tooltip" className="ui-tooltip" data-variant={variant}>
      {preview ? (
        <LayerClose.Provider value={closePreview}>
          <TooltipText content={content} shortcut={shortcut} />
        </LayerClose.Provider>
      ) : (
        <TooltipText content={content} shortcut={shortcut} />
      )}
    </span>
  )
  return (
    <>
      {child ? cloneElement(child, { ref: attach }) : children}
      {portaled && surface ? createPortal(surface, document.body) : surface}
    </>
  )
}

// Hovering a new control or link while another still has keyboard focus should leave just one tooltip on screen.
let dismissCurrentTooltip: (() => void) | undefined
let dismissCurrentPreview: (() => void) | undefined

/** Hover can cross onto the preview without giving it focus. Escape still belongs to it from elsewhere. */
function watchPreview(anchor: HTMLElement, card: HTMLElement, dismiss: () => void) {
  dismissCurrentPreview?.()
  dismissCurrentPreview = dismiss
  let crossing: ReturnType<typeof setTimeout> | undefined
  const stay = () => clearTimeout(crossing)
  const leave = (event: PointerEvent) => {
    if (event.pointerType === 'touch') return
    stay()
    crossing = setTimeout(dismiss, CROSSING_DELAY)
  }
  const key = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
    event.preventDefault()
    event.stopPropagation()
    dismiss()
  }
  const scroll = (event: Event) => {
    if (event.target instanceof Node && event.target.contains(anchor)) dismiss()
  }
  for (const node of [anchor, card]) {
    node.addEventListener('pointerenter', stay)
    node.addEventListener('pointerleave', leave)
  }
  window.addEventListener('keydown', key, true)
  window.addEventListener('blur', dismiss)
  document.addEventListener('scroll', scroll, true)
  return () => {
    if (dismissCurrentPreview === dismiss) dismissCurrentPreview = undefined
    stay()
    for (const node of [anchor, card]) {
      node.removeEventListener('pointerenter', stay)
      node.removeEventListener('pointerleave', leave)
    }
    window.removeEventListener('keydown', key, true)
    window.removeEventListener('blur', dismiss)
    document.removeEventListener('scroll', scroll, true)
  }
}

function TooltipText({ content, shortcut }: { content: ReactNode; shortcut?: string }) {
  return (
    <>
      <span>{content}</span>
      {shortcut && (
        <span>
          (<kbd>{shortcut}</kbd>)
        </span>
      )}
    </>
  )
}

/** The tooltip's surface on its own, laid out in place: for a static sheet of the design system. */
export function TooltipSurface({ content, shortcut, variant }: { content: ReactNode; shortcut?: string; variant?: 'preview' }) {
  return (
    <span className="ui-tooltip" data-static="" data-variant={variant}>
      <TooltipText content={content} shortcut={shortcut} />
    </span>
  )
}
