import { useCallback, useState } from 'react'
import { registerAuthorityCleanup } from '../core/authorityRegistry.ts'
import { useLasting } from '../hooks/useMounted.ts'

/** Maximum live widget / MCP App iframes mounted at once across the conversation transcript. */
export const MAX_ACTIVE_WIDGET_FRAMES = 4

const active = new Set<string>()
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

export function activateWidgetSlot(id: string): void {
  active.delete(id)
  active.add(id)
  while (active.size > MAX_ACTIVE_WIDGET_FRAMES) {
    const oldest = active.values().next().value
    if (oldest === undefined) break
    active.delete(oldest)
  }
  emit()
}

export function releaseWidgetSlot(id: string): void {
  if (active.delete(id)) emit()
}

export function isWidgetSlotActive(id: string): boolean {
  return active.has(id)
}

export function clearWidgetPool(): void {
  if (active.size === 0) return
  active.clear()
  emit()
}

registerAuthorityCleanup(clearWidgetPool)

/**
 * Coordinates a bounded LRU pool of live widget iframes so long conversations with dozens of interactive widgets stay
 * fast and memory-bounded; evicted widgets hibernate quietly to their summary card until reactivated.
 */
export function useWidgetPoolSlot(id: string): { active: boolean; activate: () => void; release: () => void } {
  const [live, setLive] = useState(() => active.has(id))
  // A widget keeps its place, and its state, while its computer is off stage; one that needs the place still takes it.
  useLasting(() => {
    const sync = () => setLive(active.has(id))
    listeners.add(sync)
    sync()
    return () => {
      listeners.delete(sync)
      releaseWidgetSlot(id)
    }
  }, [id])
  const activate = useCallback(() => activateWidgetSlot(id), [id])
  const release = useCallback(() => releaseWidgetSlot(id), [id])
  return { active: live, activate, release }
}
