import { createContext, useContext, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { AppSnapshot } from '@latch-code/protocol'
import { useApi } from '../core/hostScope.tsx'
import { useMounted } from '../hooks/useMounted.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import type { StagingWriteState } from './changes/useStaging.ts'
import { unknownAfter, type WriteEnd } from './delivery/model.ts'
import type { UnknownWrite } from './delivery/useDelivery.ts'
import type { PrUnknown } from './delivery/usePullRequest.ts'

/** A signed-in workbench can display the same repository in the project, the conversation and an Agent's return. */
class Entries<T> {
  private readonly values = new Map<string, T>()
  private readonly listeners = new Set<() => void>()
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get(key: string) {
    return this.values.get(key)
  }

  put(key: string, value: T | undefined) {
    if (value === undefined) this.values.delete(key)
    else this.values.set(key, value)
    for (const listener of this.listeners) listener()
  }
}

interface Attempt<T> {
  sending?: T
  unknown?: T
}

type PendingLines = Pick<StagingWriteState, 'busy' | 'unknown'>

function createScope(owner: string, access: string, lines = new Entries<PendingLines>()) {
  return {
    owner,
    access,
    lines,
    staging: new Entries<StagingWriteState>(),
    delivery: new Entries<Attempt<UnknownWrite>>(),
    pr: new Entries<Attempt<PrUnknown>>(),
  }
}
// A line write carries the file and index versions the user saw. Only the outstanding
// request survives a temporary data-scope change. Never share it with the narrower
// scope or retain a draft, an error note or an unversioned whole-file action with it.
function signedIn(
  owner: string,
  access: AppSnapshot['device']['dataScope'],
  pending = {
    files: new Entries<PendingLines>(),
    all: new Entries<PendingLines>(),
  },
) {
  const lines = access === 'files' || access === 'all' ? pending[access] : undefined
  return { owner, access, pending, current: createScope(owner, access, lines) }
}
const Context = createContext<ReturnType<typeof createScope> | undefined>(undefined)

export function GitWritesProvider({ snapshot, children }: { snapshot: AppSnapshot; children: ReactNode }) {
  const { scope } = useApi()
  const { device } = snapshot
  const owner = JSON.stringify([scope, snapshot.host?.hostId, device.id, device.listener, device.status, device.scopes?.toSorted()])
  const access = device.dataScope
  const [writes, setWrites] = useState(() => signedIn(owner, access))
  if (writes.owner !== owner || writes.access !== access) {
    // Replacing the active scope also invalidates callbacks from a previous grant.
    setWrites(signedIn(owner, access, writes.owner === owner ? writes.pending : undefined))
    return null
  }
  return <Context value={writes.current}>{children}</Context>
}

export function useGitWrites() {
  const shared = useContext(Context)
  const [local] = useState(() => (shared ? undefined : createScope('', '')))
  if (shared) return shared
  if (local) return local
  throw new Error('Missing Git write scope')
}

/** Only the same receipt can finish or retry a write. A late response belongs to its original folder. */
export function useGitRequest<T extends { requestId: string }>(entries: Entries<Attempt<T>>, key: string) {
  const snapshot = useSyncExternalStore(entries.subscribe, () => entries.get(key))
  const mounted = useMounted()
  const matches = useStableCallback(
    (original: Entries<Attempt<T>>, target: string) => mounted.current && original === entries && target === key,
  )
  return useMemo(
    () => ({
      current: () => matches(entries, key),
      sending: snapshot?.sending,
      unknown: snapshot?.unknown,
      begin(write: T, retry: boolean) {
        if (!matches(entries, key)) return false
        const held = entries.get(key)
        if (held?.sending || (retry ? held?.unknown !== write : !!held?.unknown)) return false
        entries.put(key, { ...held, sending: write })
        return true
      },
      finish(write: T, end: WriteEnd) {
        const held = entries.get(key)
        if (held?.sending !== write) return
        const unknown = unknownAfter(held.unknown, write, end)
        entries.put(key, unknown ? { unknown } : undefined)
      },
      abandon() {
        if (matches(entries, key) && snapshot?.unknown && entries.get(key) === snapshot && !snapshot.sending) entries.put(key, undefined)
      },
    }),
    [entries, key, snapshot, matches],
  )
}
