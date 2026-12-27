import { readsProjectFiles, type AppSnapshot } from '@latch-code/protocol'
import { storageDeviceCurrent } from './deviceStorageScope.ts'

type Device = Pick<AppSnapshot['device'], 'id' | 'dataScope' | 'scopes'>
const prefix = (origin: string) => 'latch.project.pending.' + origin + '.'
const owner = (device: Device) =>
  readsProjectFiles(device.dataScope) && device.scopes.includes('view') && device.scopes.includes('run')
    ? device.id + '.' + device.dataScope + '.'
    : null
const holders = new Map<string, { identity: string | null }>()

/** Revoke old handles before a new projection can render. Late writes must not restore a revoked user's text. */
export function bindProjectRequests(origin: string, device?: Device) {
  const identity = device ? owner(device) : null
  if (holders.get(origin)?.identity === identity) return
  holders.set(origin, { identity })
  const root = prefix(origin)
  try {
    for (let index = sessionStorage.length - 1; index >= 0; index--) {
      const key = sessionStorage.key(index)
      if (key?.startsWith(root) && (!identity || !key.startsWith(root + identity))) sessionStorage.removeItem(key)
    }
  } catch {
    // Storage is optional. Sending and retrying still work inside this tab.
  }
}

export function projectRequestStorage(origin: string, device: Device, id: string) {
  const holder = holders.get(origin)
  const identity = owner(device)
  const key = prefix(origin) + (identity ?? '') + id
  // Revocation and re-grant to the same device must not revive a partially completed operation.
  const sameWindow = () => !!identity && holder?.identity === identity && holder === holders.get(origin)
  const current = () => sameWindow() && storageDeviceCurrent(origin, device.id)
  return {
    key,
    sameWindow,
    read: () => (current() ? sessionStorage.getItem(key) : null),
    save(value: string | null) {
      if (!current()) return
      if (value === null) sessionStorage.removeItem(key)
      else sessionStorage.setItem(key, value)
    },
  }
}
