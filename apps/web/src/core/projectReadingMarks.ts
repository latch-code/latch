import type { AppSnapshot, CurrentDevice } from '@latch-code/protocol'
import { storageDeviceCurrent } from './deviceStorageScope.ts'
import { parseTime } from './hostClock.ts'

const originPrefix = (origin: string) => `latch.project-read/${encodeURIComponent(origin)}/`
const devicePrefix = (origin: string, deviceId: string) => `${originPrefix(origin)}${encodeURIComponent(deviceId)}/`

/** Device-local reading position for a project: the value contains only one Host timestamp. */
export function projectReadingKey(origin: string, deviceId: string, hostId: string, projectId: string): string {
  return `${devicePrefix(origin, deviceId)}${encodeURIComponent(hostId)}/${encodeURIComponent(projectId)}`
}

/** Body deltas keep the full listing's watermark. An incomplete listing cannot advance it. */
export function projectReadingTime(
  snapshot: Pick<AppSnapshot, 'tasksComplete' | 'tasksAsOf'> & { device: Pick<CurrentDevice, 'status' | 'dataScope' | 'scopes'> },
): number | undefined {
  if (
    snapshot.tasksComplete !== true
    || snapshot.device.status !== 'active'
    || snapshot.device.dataScope !== 'all'
    || !snapshot.device.scopes.includes('view')
  )
    return undefined
  return parseTime(snapshot.tasksAsOf)
}

export function readProjectReadingMark(origin: string, deviceId: string, key: string): number | undefined {
  try {
    return key.startsWith(devicePrefix(origin, deviceId)) && storageDeviceCurrent(origin, deviceId)
      ? parseTime(localStorage.getItem(key))
      : undefined
  } catch {
    return undefined
  }
}

export function saveProjectReadingMark(origin: string, deviceId: string, key: string, at: number): boolean {
  try {
    if (!key.startsWith(devicePrefix(origin, deviceId)) || !storageDeviceCurrent(origin, deviceId)) return false
    localStorage.setItem(key, new Date(at).toISOString())
    return true
  } catch {
    return false
  }
}

/** The browser's existing sign-out and device replacement cleanup also drops these positions. */
export function forgetProjectReadingMarks(origin: string, keep?: string): void {
  try {
    const prefix = originPrefix(origin)
    const retained = keep === undefined ? undefined : devicePrefix(origin, keep)
    const remove: string[] = []
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)
      if (key?.startsWith(prefix) && (retained === undefined || !key.startsWith(retained))) remove.push(key)
    }
    for (const key of remove) localStorage.removeItem(key)
  } catch {
    /* The browser has no writable storage. */
  }
}
