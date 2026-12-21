import { useSyncExternalStore } from 'react'
import { registerAuthorityCleanup } from '../core/authorityRegistry.ts'

/** Maximum number of sessions whose last edit timestamp is retained in memory. */
const MAX_PERSON_EDITS = 256

/**
 * When the person last saved a file of a session from this page, so results checked before it (a commit's hooks in
 * 交付) can say they need checking again. Memory only, this page only.
 */
const saved = new Map<string, number>()
const listeners = new Set<() => void>()
let currentAuthority: string | null | undefined

function notify(): void {
  for (const listener of listeners) listener()
}

export function clearPersonEdits(): void {
  if (saved.size === 0) return
  saved.clear()
  notify()
}

export function bindPersonEditsAuthority(authority: string | null): void {
  if (authority === currentAuthority) return
  currentAuthority = authority
  clearPersonEdits()
}

registerAuthorityCleanup(clearPersonEdits)

export function forgetPersonEdit(sessionId: string): void {
  if (!saved.delete(sessionId)) return
  notify()
}

export function notePersonEdit(sessionId: string, at = Date.now()): void {
  saved.delete(sessionId)
  saved.set(sessionId, at)
  while (saved.size > MAX_PERSON_EDITS) saved.delete(saved.keys().next().value!)
  notify()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The time of the session's last saved edit from this page; undefined before any. */
export function usePersonEditAt(sessionId: string | undefined): number | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (sessionId === undefined ? undefined : saved.get(sessionId)),
    () => undefined,
  )
}

/** A result checked at `checkedAt` predates the person's last edit. */
export const needsRecheck = (checkedAt: number | undefined, editedAt: number | undefined) =>
  checkedAt !== undefined && editedAt !== undefined && editedAt > checkedAt
