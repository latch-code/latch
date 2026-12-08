type SizeListener = (entry: ResizeObserverEntry) => void

let observer: ResizeObserver | undefined
const listeners = new Map<Element, Set<SizeListener>>()

/**
 * Calls `listener` with each size change of `element`, through one observer shared by every caller: a long conversation
 * has a row per message, and each would otherwise hold an observer of its own. A second listener on an element already
 * watched hears its next change, not its present size. Returns the way to stop.
 */
export function observeSize(element: Element, listener: SizeListener): () => void {
  observer ??= new ResizeObserver(entries => {
    for (const entry of entries) for (const each of listeners.get(entry.target) ?? []) each(entry)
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
