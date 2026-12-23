import { flushSync } from 'react-dom'

type SizeListener = (entry: ResizeObserverEntry) => void

let observer: ResizeObserver | undefined
const listeners = new Map<Element, Set<SizeListener>>()

/**
 * Calls `listener` with each size change of `element`, through one observer shared by every caller: a long conversation
 * has a row per message, and each would otherwise hold an observer of its own. What listeners set is drawn with the
 * frame that has the new size. A second listener on an element already watched hears its next change, not its present
 * size. Returns the way to stop.
 */
export function observeSize(element: Element, listener: SizeListener): () => void {
  observer ??= new ResizeObserver(entries => {
    flushSync(() => {
      for (const entry of entries) for (const each of listeners.get(entry.target) ?? []) each(entry)
    })
  })
  let own = listeners.get(element)
  if (!own) {
    own = new Set()
    listeners.set(element, own)
    observer.observe(element)
  }
  own.add(listener)
  return () => {
    const current = listeners.get(element)
    if (!current?.delete(listener) || current.size > 0) return
    listeners.delete(element)
    observer?.unobserve(element)
  }
}

const reads = new Set<() => void>()

/**
 * Runs `read` once every layout effect of the commit under way has run, still before its frame is painted, in one pass
 * with the other reads asked for meanwhile; the state they set is drawn with that frame. A row that measured itself in
 * its own layout effect would lay out the whole conversation again after each effect that wrote to the page, once per
 * row. Returns the way to cancel.
 */
export function readAfterCommit(read: () => void): () => void {
  if (reads.size === 0) queueMicrotask(readAll)
  reads.add(read)
  return () => {
    reads.delete(read)
  }
}

function readAll(): void {
  const due = [...reads]
  reads.clear()
  if (due.length > 0)
    flushSync(() => {
      for (const read of due) read()
    })
}

/** Whether the browser skips this element now (`content-visibility`, a settled turn out of view): it has not laid it out. */
export const isSkipped = (element: Element): boolean => element.checkVisibility?.({ contentVisibilityAuto: true }) === false
