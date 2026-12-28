import { useEffect, useLayoutEffect, useState } from 'react'
import type { BrowserRect } from '../../core/shell.ts'

/**
 * Whether something of the page's lies over the canvas, where the tab's view would hide it: a menu, a dialog or a
 * popover over any part of it, or anything else (a page, a scrim) found above it at its middle or corners.
 */
/**
 * A tooltip is a hover's few words beside a control, not a layer the person works in: the view stays live under it (the
 * part over the canvas is drawn under the view), so a pointer resting on 加入对话 never freezes the tab, nor keeps the
 * pointer from clicking the page.
 */
const TOOLTIP = '[role="tooltip"]'

export function overlayCovers(canvas: HTMLElement, doc: Pick<Document, 'elementFromPoint' | 'querySelectorAll'> = document): boolean {
  const area = canvas.getBoundingClientRect()
  if (area.width === 0 || area.height === 0) return false
  const inset = 12
  const points = [
    [area.left + area.width / 2, area.top + area.height / 2],
    [area.left + inset, area.top + inset],
    [area.right - inset, area.top + inset],
    [area.left + inset, area.bottom - inset],
    [area.right - inset, area.bottom - inset],
  ] as const
  for (const [x, y] of points) {
    const top = doc.elementFromPoint(x, y)
    if (top && !canvas.contains(top) && !top.closest(TOOLTIP)) return true
  }
  for (const element of doc.querySelectorAll<HTMLElement>(':popover-open, dialog[open]')) {
    if (canvas.contains(element) || element.matches(TOOLTIP)) continue
    const box = element.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) continue
    if (box.right > area.left && box.left < area.right && box.bottom > area.top && box.top < area.bottom) return true
  }
  return false
}

/** Follows the page's overlays: true while one covers the canvas. */
export function useOverlay(canvas: React.RefObject<HTMLElement | null>, active: boolean): boolean {
  const [covered, setCovered] = useState(false)
  useEffect(() => {
    if (!active) {
      setCovered(false)
      return
    }
    let frame = 0
    const check = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (canvas.current) setCovered(overlayCovers(canvas.current))
      })
    }
    const observer = new MutationObserver(check)
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open', 'popover', 'class', 'style'],
    })
    document.addEventListener('toggle', check, true)
    window.addEventListener('resize', check)
    check()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      document.removeEventListener('toggle', check, true)
      window.removeEventListener('resize', check)
    }
  }, [active, canvas])
  return covered
}

/** The canvas's rectangle in CSS pixels of the page, followed through resizes and the panel's slide. */
export function useCanvasRect(canvas: React.RefObject<HTMLElement | null>, active: boolean): BrowserRect | null {
  const [rect, setRect] = useState<BrowserRect | null>(null)
  useLayoutEffect(() => {
    if (!active) {
      setRect(null)
      return
    }
    let frame = 0
    let until = 0
    const read = () => {
      const element = canvas.current
      if (!element) return
      const box = element.getBoundingClientRect()
      const next = { x: box.left, y: box.top, width: box.width, height: box.height }
      setRect(previous =>
        previous && previous.x === next.x && previous.y === next.y && previous.width === next.width && previous.height === next.height
          ? previous
          : next,
      )
    }
    // A slide or resize moves the canvas without changing its size: follow it frame by frame for a moment.
    const follow = () => {
      until = performance.now() + 450
      cancelAnimationFrame(frame)
      const step = () => {
        read()
        if (performance.now() < until) frame = requestAnimationFrame(step)
      }
      step()
    }
    const LAYOUT_PROPS = new Set([
      'grid-template-columns',
      'grid-template-rows',
      'width',
      'height',
      'max-width',
      'max-height',
      'left',
      'right',
      'top',
      'bottom',
      'transform',
      'margin-left',
      'margin-right',
      'padding-left',
      'padding-right',
    ])
    const onTransition = (event: TransitionEvent) => {
      if (!LAYOUT_PROPS.has(event.propertyName)) return
      const target = event.target
      const element = canvas.current
      if (
        !(target instanceof Element)
        || !element
        || (!target.contains(element) && !target.matches('.app-shell, .workspace, .inspector-column, .terminal-dock'))
      )
        return
      follow()
    }
    const observer = new ResizeObserver(follow)
    if (canvas.current) observer.observe(canvas.current)
    observer.observe(document.documentElement)
    window.addEventListener('resize', follow)
    document.addEventListener('transitionrun', onTransition, true)
    document.addEventListener('transitionend', onTransition, true)
    follow()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', follow)
      document.removeEventListener('transitionrun', onTransition, true)
      document.removeEventListener('transitionend', onTransition, true)
    }
  }, [active, canvas])
  return rect
}
