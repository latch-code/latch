import { useSyncExternalStore } from 'react'
import type { AppSnapshot } from '@latch-code/protocol'
import { listedAgents, readsAgents } from '../agents/model.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import type { LatchShell } from '../core/shell.ts'
import type { ShellEntry } from '../shell/routes.ts'

/**
 * What the first-run flow does when the page has what it needs to decide, once per page load:
 * - `show`: this Mac's own desktop window, a device that manages the Host here, no session on the Host yet and no record
 *   in main that the flow was shown, on a listing the Host says is whole;
 * - `record`: the same window, but the Host already has sessions (someone who used Latch before): main writes the record
 *   and nothing shows;
 * - `none`: anything else (a browser, a phone, another computer's window, an older shell with nowhere to record it, or
 *   the record is there). The flow then opens only from 设置 › 通用.
 */
export type OnboardingGate = 'show' | 'record' | 'none'

export function onboardingGate({
  shell,
  access,
  catalogLoaded,
  sessions,
  complete,
  done,
}: {
  shell: Pick<LatchShell, 'kind' | 'remote' | 'onboarding'> | null
  access: Pick<DeviceAccess, 'legacy' | 'local' | 'admin'>
  catalogLoaded: boolean
  sessions: number
  /** The Host listed every session (`tasksComplete`); an empty partial listing proves nothing. */
  complete: boolean
  /** main's record; undefined while it is read or when it could not be. */
  done: boolean | undefined
}): OnboardingGate {
  if (shell?.kind !== 'electron' || shell.remote === true || !shell.onboarding) return 'none'
  if (access.legacy || !access.local || !access.admin || !catalogLoaded || done !== false) return 'none'
  if (sessions > 0) return 'record'
  return complete ? 'show' : 'none'
}

/**
 * Whether the flow ends with 「第一位 Agent」: this device may create one and read the list, and the Host listed none. A
 * list the Host withheld (`customAgents` undefined) proves nothing, so the flow then ends on the phone step.
 */
export function offersFirstAgent({
  entries,
  access,
  snapshot,
}: {
  entries: readonly ShellEntry[]
  access: Pick<DeviceAccess, 'scopes'>
  snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent' | 'device'>
}): boolean {
  return (
    entries.includes('agents')
    && access.scopes.has('run')
    && access.scopes.has('view')
    && readsAgents(snapshot)
    && listedAgents(snapshot)?.length === 0
  )
}

/** 「重新查看引导」: an open asked for from settings, read by the one layer the shell mounts. */
let requested = 0
const listeners = new Set<() => void>()

export function requestOnboarding(): void {
  requested++
  for (const listener of listeners) listener()
}

export function useOnboardingRequests(): number {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    () => requested,
  )
}

/**
 * ⌘/Ctrl+↵ as the flow's primary action: one press, not a held key's repeats, not while an input method composes, and
 * not while a dialog opened over the flow (the pairing sheet) has the keys.
 */
export function primaryShortcut(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'repeat' | 'isComposing' | 'keyCode'>,
  mac: boolean,
): 'act' | 'swallow' | 'pass' {
  if (event.key !== 'Enter' || !(mac ? event.metaKey : event.ctrlKey)) return 'pass'
  if (event.repeat || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey) return 'swallow'
  return 'act'
}

/**
 * Where a key moves a radio group laid out as a column: ↑/← back and ↓/→ on, wrapping, Home and End to the ends;
 * undefined for any other key, which the group leaves alone.
 */
export function radioStep(key: string, current: number, count: number): number | undefined {
  if (count <= 0) return undefined
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  const step = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : key === 'ArrowUp' || key === 'ArrowLeft' ? -1 : 0
  if (step === 0) return undefined
  return (((current + step) % count) + count) % count
}
