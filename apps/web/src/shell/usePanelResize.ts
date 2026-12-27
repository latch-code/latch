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
  const pending = useRef<{ frame: number; width: number } | null>(null)
  const onDragStart = () => {
    start.current = width
    begin?.()
  }
  const onResize = (raw: number, phase: ResizePhase) => {
    const next = Math.round(Math.min(Math.max(raw, min), max))
    if (phase === 'commit') {
      if (pending.current) cancelAnimationFrame(pending.current.frame)
      pending.current = null
      // A click preserves a constrained preference, even if the other column closed during the press.
      const unchanged = raw === start.current || next === width
      start.current = undefined
      paint(unchanged ? width : next, phase)
      if (!unchanged) save(next)
    } else if (pending.current) {
      pending.current.width = next
    } else {
      const frame = requestAnimationFrame(() => {
        if (pending.current) paint(pending.current.width, 'drag')
        pending.current = null
      })
      pending.current = { frame, width: next }
    }
  }
  return { edge: 'start' as const, value: width, min, max, onDragStart, onResize }
}
