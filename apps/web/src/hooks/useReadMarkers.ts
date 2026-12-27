import { useCallback, useLayoutEffect, useMemo, useReducer } from 'react'
import type { TaskSummary } from '@latch-code/protocol'
import type { LiveDetail } from '../core/liveDetail.ts'
import { emptySeen, isUnread, markSeen, pruneSeen, readSeen, writeSeen, type SeenState } from '../sessions.ts'

/** A device's last committed positions. Stream ticks never invalidate the whole shell. */
class ReadBook {
  seen: SeenState
  viewed: string | null = null
  private saved: SeenState | null = null

  constructor(private readonly key: string) {
    this.seen = readSeen(key) ?? emptySeen()
  }

  commit(before: SeenState, seen: SeenState, viewed: string | null) {
    // A manual mark or a streamed tick may have landed while this render was suspended.
    if (this.seen !== before) return
    this.viewed = viewed
    this.seen = seen
    if (this.saved !== seen) {
      this.saved = seen
      writeSeen(this.key, seen)
    }
  }

  record(id: string, at: string) {
    // A manual override changes what the row shows, so leave it to the normal publication.
    if (this.seen.unread?.[id] || document.visibilityState === 'hidden') return false
    const next = markSeen(this.seen, id, at)
    if (next !== this.seen) {
      this.seen = this.saved = next
      writeSeen(this.key, next)
    }
    return true
  }

  update(next: SeenState) {
    if (next === this.seen) return false
    this.seen = next
    return true
  }
}

/**
 * Read positions for one device. Derive the next position with the render that opened it,
 * committing it only when that render reached the screen. This avoids replaying the whole
 * workbench while rendering a new message. A manual override still needs a render of its own.
 */
export function useReadMarkers(
  origin: string,
  deviceId: string,
  tasks: TaskSummary[],
  selected: Pick<TaskSummary, 'id' | 'updatedAt'> | undefined,
  activelyViewing: boolean,
  live?: LiveDetail,
) {
  const seenKey = `latch.seen.${origin}.${deviceId}`
  const book = useMemo(() => new ReadBook(seenKey), [seenKey])
  const [, redraw] = useReducer(count => count + 1, 0)
  const id = selected?.id
  const updatedAt = selected?.updatedAt
  const viewed = activelyViewing && id !== undefined && updatedAt !== undefined ? `${id}\n${updatedAt}` : null
  const before = book.seen
  let seen =
    viewed !== book.viewed && activelyViewing && id !== undefined && updatedAt !== undefined ? markSeen(before, id, updatedAt) : before
  if (tasks.length + 50 < Object.keys(seen.seen).length) seen = pruneSeen(seen, tasks)
  useLayoutEffect(() => {
    book.commit(before, seen, viewed)
  }, [book, before, viewed, seen])
  useLayoutEffect(() => {
    if (!activelyViewing || !live || !id) return undefined
    return live.watchReading(id, at => book.record(id, at))
  }, [book, id, activelyViewing, live])
  const setSeen = useCallback(
    (update: SeenState | ((previous: SeenState) => SeenState)) => {
      const next = typeof update === 'function' ? update(book.seen) : update
      if (book.update(next)) redraw()
    },
    [book],
  )
  const unread = useCallback((task: TaskSummary) => isUnread(task, seen), [seen])
  return { seen, seenKey, setSeen, unread }
}
