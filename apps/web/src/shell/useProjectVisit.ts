import { useEffect, useState } from 'react'
import { storageScope } from '../core/apiHost.ts'
import { parseTime } from '../core/hostClock.ts'
import { projectReadingKey, readProjectReadingMark, saveProjectReadingMark } from '../core/projectReadingMarks.ts'
import type { ShellState } from './useShellLayout.tsx'

/**
 * Keep this visit's baseline while reviewing a card, also over a way out and back (`kept`). The explicit reading mark in
 * the Agent's own view stays separate.
 */
export function useProjectVisit(shell: ShellState, id: string, visible: boolean, kept?: { lastVisit: number | undefined }) {
  const { device, host, tasksAsOf, tasksComplete } = shell.snapshot
  const origin = storageScope(shell.api)
  const key = projectReadingKey(origin, device.id, host.hostId, id) + '/tasks/' + device.dataScope
  const [last] = useState(() => (kept ? kept.lastVisit : readProjectReadingMark(origin, device.id, key)))
  const eligible =
    visible
    && shell.onStage
    && !shell.board
    && !shell.underSettings
    && !shell.drawer.open
    && shell.connection === 'connected'
    && device.status === 'active'
    && device.scopes.includes('view')
  // Only a complete listing carries the Host's clock at the start of its read.
  const asOf = tasksComplete ? parseTime(tasksAsOf) : undefined
  useEffect(() => {
    if (!eligible || asOf === undefined) return undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const visit = () => {
      clearTimeout(timer)
      if (document.hidden || !document.hasFocus()) return
      timer = setTimeout(() => {
        if (document.hidden || !document.hasFocus()) return
        const stored = readProjectReadingMark(origin, device.id, key)
        if (stored === undefined || stored < asOf) saveProjectReadingMark(origin, device.id, key, asOf)
      }, 700)
    }
    visit()
    document.addEventListener('visibilitychange', visit)
    window.addEventListener('focus', visit)
    window.addEventListener('blur', visit)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', visit)
      window.removeEventListener('focus', visit)
      window.removeEventListener('blur', visit)
    }
  }, [eligible, asOf, origin, device.id, key])
  return last !== undefined && asOf !== undefined && last <= asOf ? last : undefined
}
