import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { projectPinKey, type ProjectPin } from './preferences.ts'

// Only replace the slots currently on the screen. Offline and filtered computers keep theirs.
export function reorderVisiblePins(all: readonly string[], order: readonly string[]): string[] {
  const visible = new Set(order)
  let index = 0
  const next = all.map(key => (visible.has(key) ? (order[index++] ?? key) : key))
  return visible.size === order.length && index === order.length ? next : [...all]
}

function readOrder(key: string, limit: number): string[] {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0))].slice(0, limit)
  } catch {
    return []
  }
}

export function usePinOrder(key: string, limit = 128): readonly [readonly string[], (order: readonly string[]) => void] {
  const initial = useMemo(() => ({ key, order: readOrder(key, limit) }), [key, limit])
  const [current, setCurrent] = useState(initial)
  // A render for a different device must never see the old device's order.
  if (current.key !== key) setCurrent(initial)
  const saveOrder = useCallback(
    (next: readonly string[]) => {
      const order = [...new Set(next.filter(Boolean))].slice(0, limit)
      setCurrent({ key, order })
      try {
        if (order.length) window.localStorage.setItem(key, JSON.stringify(order))
        else window.localStorage.removeItem(key)
      } catch {
        // The current page still has the chosen order if storage is disabled.
      }
    },
    [key, limit],
  )
  return [current.key === key ? current.order : initial.order, saveOrder] as const
}

const sessionPrefix = 'session:'
export const sessionPinKey = (id: string) => sessionPrefix + id

/** Keep the position of an unseen session until the Host returns a complete list or explicitly unpins it. */
export function sessionPinKeys(saved: readonly string[], tasks: readonly Pick<TaskSummary, 'id' | 'pinned'>[], complete: boolean) {
  const missing = new Set(complete ? [] : saved.filter(key => key.startsWith(sessionPrefix)).map(key => key.slice(sessionPrefix.length)))
  const keys: string[] = []
  for (const task of tasks) {
    missing.delete(task.id)
    if (task.pinned) keys.push(sessionPinKey(task.id))
  }
  for (const id of missing) keys.push(sessionPinKey(id))
  return keys
}

export function reconcilePinOrder(order: readonly string[], current: readonly string[]): readonly string[] {
  const remaining = new Set(current)
  const result = order.filter(key => remaining.delete(key))
  if (!remaining.size && result.length === order.length) return order
  return [...result, ...remaining]
}

// Only store the relative order of IDs. The Host still determines whether each local session is pinned.
export function useCodePinOrder(home: string | undefined, pins: readonly ProjectPin[], snapshot: AppSnapshot) {
  const { tasks } = snapshot
  const device = snapshot.device.id
  const complete = snapshot.tasksComplete === true && snapshot.device.dataScope === 'all'
  const [saved, save] = usePinOrder(`latch.code-pins-order.${home ?? ''}.${device}`, 1024)
  const sessionKeys = useMemo(() => sessionPinKeys(saved, tasks, complete).join('\0'), [saved, tasks, complete])
  const order = useMemo(
    () =>
      reconcilePinOrder(saved, [
        ...pins.filter(pin => pin.home === home && pin.device === device).map(projectPinKey),
        ...(sessionKeys ? sessionKeys.split('\0') : []),
      ]),
    [home, device, saved, pins, sessionKeys],
  )
  useEffect(() => {
    if (home && order !== saved && order.length <= 1024) save(order)
  }, [home, order, saved, save])
  const move = useCallback((keys: readonly string[]) => save(reorderVisiblePins(order, keys)), [order, save])
  return useMemo(() => ({ order, move }), [order, move])
}
