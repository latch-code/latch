import type { AppSnapshot } from '@latch-code/protocol'
import { useSyncExternalStore } from 'react'
import { useApi } from './hostScope.tsx'

/**
 * Where a refused confirmation's 「查看会话」 and 「停止会话」 lead: each computer's workspace provides them while it is
 * mounted, so the card in a settings page and the dock outside the workspace reach the sessions of the computer asked.
 */
export interface SessionLinks {
  snapshot: Pick<AppSnapshot, 'tasks' | 'catalog'>
  open: (sessionId: string) => void
  stop: (sessionId: string) => Promise<void>
}

/** By computer (`HostApi.scope`); this Mac's are under ''. */
const links = new Map<string, SessionLinks>()
const listeners = new Set<() => void>()

export function provideSessionLinks(next: SessionLinks | null, scope = ''): void {
  if (next) links.set(scope, next)
  else links.delete(scope)
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useSessionLinks(): SessionLinks | null {
  const { scope } = useApi()
  return useSyncExternalStore(
    subscribe,
    () => links.get(scope) ?? null,
    () => null,
  )
}
