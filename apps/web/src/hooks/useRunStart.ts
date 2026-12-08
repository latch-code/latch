import { useEffect, useRef, useState } from 'react'
import type { TaskSummary } from '@latch-code/protocol'
import { isActive } from '../format.ts'

/**
 * Fallback for a Host without a start time: when this page saw the selected session's run start (`Date.now()` then).
 * Only a run this page saw start gets one. A null selection still records transitions so switching back can resume its
 * elapsed time. The clock itself ticks where it is drawn, so the time passing renders nothing here.
 */
export function useRunStart(tasks: TaskSummary[], selectedId: string | null): number | undefined {
  const activeBefore = useRef<Set<string> | null>(null)
  const [starts, setStarts] = useState(() => new Map<string, number>())

  useEffect(() => {
    const previous = activeBefore.current
    const active = new Set<string>()
    const startedAt = Date.now()
    let changed: Map<string, number> | undefined
    for (const task of tasks) {
      if (isActive(task.status)) {
        active.add(task.id)
        if (previous !== null && !previous.has(task.id) && !starts.has(task.id)) (changed ??= new Map(starts)).set(task.id, startedAt)
      } else if (starts.has(task.id)) (changed ??= new Map(starts)).delete(task.id)
    }
    activeBefore.current = active
    if (changed) setStarts(changed)
  }, [tasks, starts])

  return selectedId === null ? undefined : starts.get(selectedId)
}
