import { useRef } from 'react'
import type { ResizePhase } from '@latch-code/ui'

interface PanelResize {
  width: number
  min: number
  max: number
  begin?: () => void
  paint: (width: number, phase: ResizePhase) => void
  save: (width: number) => void
}

/** Update only the track during a drag. ResizeHandle also commits on interrupted drags. */
export function usePanelResize({ width, min, max, begin, paint, save }: PanelResize) {
  const start = useRef<number | undefined>(undefined)
  const lastPainted = useRef<number | null>(null)
  const onDragStart = () => {
    start.current = width
    lastPainted.current = width
    begin?.()
  }
  const onResize = (raw: number, phase: ResizePhase) => {
    const next = Math.round(Math.min(Math.max(raw, min), max))
    if (phase === 'commit') {
      // A click preserves a constrained preference, even if the other column closed during the press.
      const unchanged = raw === start.current || next === width
      start.current = undefined
      lastPainted.current = null
      paint(unchanged ? width : next, phase)
      if (!unchanged) save(next)
      return
    }
    if (next === lastPainted.current) return
    lastPainted.current = next
    // Pointermove is already vsync-aligned; updating CSS custom properties directly avoids a 1-frame rAF delay.
    paint(next, 'drag')
  }
  return { edge: 'start' as const, value: width, min, max, onDragStart, onResize }
}
