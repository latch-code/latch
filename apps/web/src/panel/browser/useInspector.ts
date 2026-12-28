import { useLayoutEffect, useRef, type Dispatch, type SetStateAction } from 'react'
import { useStableCallback } from '../../hooks/useStableCallback.ts'
import type { BrowserImage, BrowserRect, BrowserScroll, ShellBrowser } from '../../core/shell.ts'
import type { DesignPin } from './model.ts'

function move(pin: DesignPin, rects: Map<string, BrowserRect | null>, dx: number, dy: number): DesignPin {
  if (pin.kind === 'region') return dx || dy ? { ...pin, rect: { ...pin.rect, x: pin.rect.x - dx, y: pin.rect.y - dy } } : pin
  const rect = pin.target.handle && rects.get(pin.target.handle)
  const before = pin.target.rect
  if (!rect || (before.x === rect.x && before.y === rect.y && before.width === rect.width && before.height === rect.height)) return pin
  return {
    ...pin,
    point: { x: Math.max(0, pin.point.x + rect.x - before.x), y: Math.max(0, pin.point.y + rect.y - before.y) },
    target: { ...pin.target, rect },
  }
}

/** One capture at a time. Coalesce wheel deltas while Chromium repaints and send only changed frames. */
export function useInspector({
  shell,
  tabId,
  enabled,
  active,
  pins,
  setActive,
  setPins,
  setFrame,
  onError,
}: {
  shell: ShellBrowser
  tabId: string | undefined
  enabled: boolean
  active: DesignPin | null
  pins: DesignPin[]
  setActive: Dispatch<SetStateAction<DesignPin | null>>
  setPins: Dispatch<SetStateAction<DesignPin[]>>
  setFrame: (image: BrowserImage | null) => void
  onError: () => void
}) {
  const handles = useStableCallback(() => [
    ...new Set([...pins, active].flatMap(pin => (pin?.kind === 'element' && pin.target.handle ? [pin.target.handle] : []))),
  ])
  const report = useStableCallback(onError)
  const request = useRef<((scroll?: BrowserScroll) => void) | null>(null)
  useLayoutEffect(() => {
    const inspector = shell.inspector
    if (!tabId || !enabled || !inspector) return
    let stopped = false,
      working = false,
      force = true
    let failures = 0
    let quiet = 0
    let scroll: BrowserScroll | null = null
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      if (working || stopped) return
      working = true
      const current = handles()
      const delta = scroll
      scroll = null
      const full = force
      force = false
      try {
        const result = await inspector(tabId, current, delta, full)
        if (stopped) return
        if (!result.ok) {
          // The bounds update, initial capture and hiding the native view can overlap by one frame.
          if (result.error === 'hidden' || result.error === 'busy' || result.error === 'capture-failed') {
            force = true
            if (++failures < 4) return
          }
          setFrame(null)
          report()
          stopped = true
          return
        }
        failures = 0
        quiet = result.image || result.dx || result.dy ? 0 : Math.min(quiet + 1, 4)
        if (result.image) setFrame(result.image)
        if (result.image || result.dx || result.dy) {
          const rects = new Map(current.map((id, i) => [id, result.rects[i] ?? null]))
          const adjust = (pin: DesignPin) => move(pin, rects, result.dx, result.dy)
          setActive(previous => (previous ? adjust(previous) : null))
          setPins(previous => (previous.length ? previous.map(adjust) : previous))
        }
      } catch {
        if (!stopped) report()
        stopped = true
      } finally {
        working = false
        if (!stopped) timer = setTimeout(() => void tick(), failures ? 80 : scroll || force ? 0 : quiet >= 4 ? 640 : 160)
      }
    }
    request.current = input => {
      quiet = 0
      if (input) {
        const clamp = (n: number) => Math.max(-4096, Math.min(4096, n))
        scroll = { ...input, dx: clamp(input.dx + (scroll?.dx ?? 0)), dy: clamp(input.dy + (scroll?.dy ?? 0)) }
      } else force = true
      clearTimeout(timer)
      if (!working) timer = setTimeout(() => void tick(), 12)
    }
    void tick()
    return () => {
      stopped = true
      clearTimeout(timer)
      request.current = null
    }
  }, [shell, tabId, enabled, handles, report, setActive, setPins, setFrame])
  return (input?: BrowserScroll) => request.current?.(input)
}
