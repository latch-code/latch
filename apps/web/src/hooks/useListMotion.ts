import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { EASING, MOTION, motionAllowed } from '@latch-code/ui'

/** How long a leaving row takes to fold away (--m-micro in the stylesheets, plus a frame). */
const LEAVE_MS = MOTION.micro + 20

/** The system's preference, or 减弱 on this device. */
const reducedMotion = () => !motionAllowed()

/**
 * Motion for a list the Host reorders: a row that moves slides from where it was and a row that arrives fades in while
 * the rows it pushes slide down, both over --m-enter. Each `[data-flip-id]` element is measured against its scope (the nearest
 * `[data-flip-scope]` above it, else the list), so a row that moves with its group does not slide twice. Measures again
 * whenever `signature` (the rendered order) changes. A change of `context` (a new filter or search) and the first render
 * only measure: the list is redrawn, not moved. Reduced motion and an active layout transition both skip list motion.
 */
export function useListMotion(
  root: RefObject<HTMLElement | null>,
  context: string,
  signature: string,
  layoutMoving?: (container: HTMLElement) => boolean,
): () => void {
  const positions = useRef<{ context: string; signature: string; tops: Map<string, number> } | null>(null)
  useLayoutEffect(() => {
    const last = positions.current
    if (last?.context === context && last.signature === signature) return
    const container = root.current
    const previous = last?.context === context && container && !reducedMotion() && !layoutMoving?.(container) ? last.tops : null
    positions.current = { context, signature, tops: measureRows(container, previous) }
  }, [root, context, signature, layoutMoving])
  // After content folds away, refresh the positions without moving anything.
  return useCallback(() => {
    const last = positions.current
    if (last) positions.current = { ...last, tops: measureRows(root.current, null) }
  }, [root])
}

/** Past this many rows moving at once, the list just redraws: a reshuffle of the whole list reads better without motion. */
const FLIP_LIMIT = 30

/** Where each row stands in its scope; with the positions from before, the rows that moved slide from there. */
function measureRows(container: HTMLElement | null, previous: Map<string, number> | null): Map<string, number> {
  const tops = new Map<string, number>()
  if (!container) return tops
  const containerTop = container.getBoundingClientRect().top - container.scrollTop
  const scopeTops = new Map<HTMLElement, number>()
  const moves: Array<() => void> = []
  for (const element of container.querySelectorAll<HTMLElement>('[data-flip-id]')) {
    const scope = element.parentElement?.closest<HTMLElement>('[data-flip-scope]')
    let scopeTop = containerTop
    if (scope) {
      scopeTop = scopeTops.get(scope) ?? scope.getBoundingClientRect().top
      scopeTops.set(scope, scopeTop)
    }
    const top = element.getBoundingClientRect().top - scopeTop
    const id = `${scope?.dataset.flipId ?? ''}\u0000${element.dataset.flipId ?? ''}`
    tops.set(id, top)
    if (previous === null) continue
    const before = previous.get(id)
    if (before === undefined)
      moves.push(() => element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: MOTION.enter, easing: EASING.enter }))
    else if (Math.abs(before - top) >= 1)
      moves.push(() =>
        element.animate([{ transform: `translateY(${before - top}px)` }, { transform: 'none' }], {
          duration: MOTION.enter,
          easing: EASING.enter,
        }),
      )
  }
  if (moves.length <= FLIP_LIMIT) for (const move of moves) move()
  return tops
}

/**
 * Keeps items that left the list for one fold (--m-micro) at the place they had, marked `leaving`, so the list can fold
 * them away instead of dropping them; `settled` runs once they are gone. When `context` changed (a filter or search)
 * they go at once.
 */
export function usePresence<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  context: string,
  settled?: () => void,
): Array<{ item: T; leaving: boolean }> {
  const prevRef = useRef<{ items: readonly T[]; context: string }>({ items, context })
  const [leaving, setLeaving] = useState<Array<{ item: T; index: number }>>([])
  let nextLeaving = leaving
  const prev = prevRef.current
  if (prev.items !== items || prev.context !== context) {
    prevRef.current = { items, context }
    if (prev.context !== context) {
      if (leaving.length > 0) {
        nextLeaving = []
        setLeaving(nextLeaving)
      }
    } else {
      let keys: Set<string> | undefined
      const gone =
        !reducedMotion() && prev.items.length > 0
          ? (() => {
              keys = new Set(items.map(keyOf))
              return prev.items.flatMap((item, index) => (keys!.has(keyOf(item)) ? [] : [{ item, index }]))
            })()
          : []
      const kept =
        leaving.length > 0
          ? (() => {
              keys ??= new Set(items.map(keyOf))
              return leaving.filter(entry => !keys!.has(keyOf(entry.item)))
            })()
          : leaving
      if (gone.length > 0 || kept.length !== leaving.length) {
        nextLeaving = [...kept, ...gone]
        setLeaving(nextLeaving)
      }
    }
  }
  useEffect(() => {
    if (leaving.length === 0) return undefined
    const timer = setTimeout(() => {
      setLeaving([])
    }, LEAVE_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [leaving])
  const hadLeaving = useRef(false)
  useLayoutEffect(() => {
    if (hadLeaving.current && leaving.length === 0) settled?.()
    hadLeaving.current = leaving.length > 0
  }, [leaving, settled])
  const merged: Array<{ item: T; leaving: boolean }> = items.map(item => ({ item, leaving: false }))
  if (nextLeaving.length > 0) {
    for (const entry of nextLeaving.toSorted((a, b) => a.index - b.index))
      merged.splice(Math.min(entry.index, merged.length), 0, { item: entry.item, leaving: true })
  }
  return merged
}
