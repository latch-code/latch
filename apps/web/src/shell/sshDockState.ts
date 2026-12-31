import { useSyncExternalStore } from 'react'

interface SshDockSnapshot {
  openHostId: string | undefined
  closeActive: (() => void) | undefined
}

let state: SshDockSnapshot = {
  openHostId: undefined,
  closeActive: undefined,
}

const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

export const sshDockStore = {
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  getSnapshot: () => state,
  publish(openHostId: string | undefined, closeActive: (() => void) | undefined) {
    if (state.openHostId === openHostId && state.closeActive === closeActive) return
    state = { openHostId, closeActive }
    emit()
  },
}

export function useSshDockSnapshot(): SshDockSnapshot {
  return useSyncExternalStore(sshDockStore.subscribe, sshDockStore.getSnapshot, sshDockStore.getSnapshot)
}
