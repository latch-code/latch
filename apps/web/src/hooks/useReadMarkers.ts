import { useCallback, useEffect, useRef, useState } from 'react'
import type { TaskSummary } from '@latch-code/protocol'
import { emptySeen, isUnread, markSeen, pruneSeen, readSeen, writeSeen, type SeenState } from '../sessions.ts'

/**
 * What this device has read. A row can keep its unread callback after the conversation it was rendered beside has closed.
 */
export function useReadMarkers(
  origin: string,
  deviceId: string,
  tasks: TaskSummary[],
  selected: Pick<TaskSummary, 'id' | 'updatedAt'> | undefined,
  activelyViewing: boolean,
) {
  const seenKey = `latch.seen.${origin}.${deviceId}`
  const [seen, setSeen] = useState<SeenState>(() => readSeen(seenKey) ?? emptySeen())
  const loadedKey = useRef(seenKey)
  useEffect(() => {
    if (loadedKey.current === seenKey) return
    loadedKey.current = seenKey
    setSeen(readSeen(seenKey) ?? emptySeen())
  }, [seenKey])
  const id = selected?.id
  const updatedAt = selected?.updatedAt
  // While rendering, not after it: the open session is never drawn as unread first, nor the workbench a second time.
  // Only when what is viewed changes, so the open session can still be marked as unread.
  const viewed = activelyViewing && id !== undefined && updatedAt !== undefined ? `${id}\n${updatedAt}` : null
  const [marked, setMarked] = useState<string | null>(null)
  if (marked !== viewed) {
    setMarked(viewed)
    if (viewed !== null && id !== undefined && updatedAt !== undefined) setSeen(previous => markSeen(previous, id, updatedAt))
  }
  useEffect(() => {
    setSeen(previous => (Object.keys(previous.seen).length > tasks.length + 50 ? pruneSeen(previous, tasks) : previous))
  }, [tasks])
  useEffect(() => {
    writeSeen(seenKey, seen)
  }, [seenKey, seen])
  const unread = useCallback((task: TaskSummary) => isUnread(task, seen), [seen])
  return { seen, seenKey, setSeen, unread }
}
