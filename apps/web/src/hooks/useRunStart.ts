import { useEffect, useReducer, useRef } from 'react'
import type { TaskSummary } from '@latch-code/protocol'
import { isActive } from '../format.ts'

/**
 * Fallback for a Host without a start time: when this page saw the selected session's run start (`Date.now()` then).
 * Only a run this page saw start gets one. A null selection still records transitions so switching back can resume its
 * elapsed time. The clock itself ticks where it is drawn, so the time passing renders nothing here.
 */
export function useRunStart(tasks: TaskSummary[], selectedId: string | null): number | undefined {
  const activeBefore = useRef<Set<string> | null>(null)
  const starts = useRef(new Map<string, number>())
  const [, redraw] = useReducer((count: number) => count + 1, 0)
  const running = selectedId !== null && tasks.some(task => task.id === selectedId && isActive(task.status))
  const shown = running ? starts.current.get(selectedId) : undefined

  useEffect(() => {
    const previous = activeBefore.current
    const active = new Set<string>()
    for (const task of tasks) {
      if (isActive(task.status)) {
        active.add(task.id)
        if (previous !== null && !previous.has(task.id) && !starts.current.has(task.id)) starts.current.set(task.id, Date.now())
      } else starts.current.delete(task.id)
    }
    activeBefore.current = active
    // The whole workbench draws from here: only a start that is shown is worth drawing it again.
    if (running && starts.current.get(selectedId) !== shown) redraw()
  }, [tasks, selectedId, running, shown])

  return shown
}
