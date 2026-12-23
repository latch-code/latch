import { useSyncExternalStore } from 'react'
import { storageScope, type HostRef } from '../core/apiHost.ts'
import { readStorage } from '../core/storageKeys.ts'

/**
 * Which 待办's page 看板 shows in place of its board, per Host for this tab: kept in `sessionStorage` (the id only, never its
 * text) so 对话 and back, and a reload, find the same page. Another device's id is never read. The board unmounts
 * while 对话 shows, so the page cannot live in its state.
 */
const key = (api: HostRef) => `latch.board.item.${storageScope(api)}`
const ITEM_ID = /^itm_[A-Za-z0-9_-]{22}$/u

interface Stored {
  deviceId: string
  itemId: string
}

export interface WorkItemSessionTarget {
  sessionId: string
  messageId?: string
  userMessageId?: string
  runId?: string
  decision?: { kind: 'approval' | 'question'; id: string; runId: string }
  panel?: 'changes' | 'delivery'
  commitSha?: string
  pullRequest?: true
}

const listeners = new Set<() => void>()
const current = new Map<string, Stored | null>()
function stored(api: HostRef): Stored | null {
  const scope = storageScope(api)
  if (!current.has(scope)) current.set(scope, read(api))
  return current.get(scope) ?? null
}

function read(api: HostRef): Stored | null {
  try {
    const value: unknown = JSON.parse(readStorage('sessionStorage', key(api)) ?? 'null')
    if (typeof value !== 'object' || value === null) return null
    const { deviceId, itemId } = value as Record<string, unknown>
    return typeof deviceId === 'string' && typeof itemId === 'string' && ITEM_ID.test(itemId) ? { deviceId, itemId } : null
  } catch {
    return null
  }
}

function write(api: HostRef, next: Stored | null): void {
  current.set(storageScope(api), next)
  try {
    if (next) sessionStorage.setItem(key(api), JSON.stringify(next))
    else sessionStorage.removeItem(key(api))
  } catch {
    // Without storage the page still opens; a reload finds the board.
  }
  for (const listener of listeners) listener()
}

/** 看板 shows this 待办's page next time it is in front (and now, if it is). */
export function openItemPage(api: HostRef, deviceId: string, itemId: string): void {
  const now = stored(api)
  if (now?.deviceId === deviceId && now.itemId === itemId) return
  write(api, { deviceId, itemId })
}

/** Back to the board. */
export function closeItemPage(api: HostRef): void {
  if (stored(api)) write(api, null)
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The 待办 whose page is open on this device, if any. */
export function useItemPage(api: HostRef, deviceId: string): string | null {
  const open = useSyncExternalStore(subscribe, () => stored(api))
  return open?.deviceId === deviceId ? open.itemId : null
}
