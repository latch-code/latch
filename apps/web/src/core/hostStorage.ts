// Project reading marks keep the scope percent-encoded in their keys.
const HOST_SCOPE = /latch(?::\/\/|%3A%2F%2F)h-([a-z2-7]{52})(?![a-z2-7])/u

function purge(storage: Storage, keep: ReadonlySet<string>): void {
  const stale: string[] = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    const hostId = key === null ? undefined : HOST_SCOPE.exec(key)?.[1]
    if (key !== null && hostId !== undefined && !keep.has(hostId)) stale.push(key)
  }
  for (const key of stale) storage.removeItem(key)
}

/**
 * Removes what this page stored for computers that are no longer listed (removed, or their access revoked): drafts,
 * unanswered writes, the last selection. Everything of another computer is kept under `storageScope`, which names its
 * `hostId`, so this needs no record of the device it was enrolled as.
 */
export function purgeHostStorage(keep: ReadonlySet<string>): void {
  for (const kind of ['localStorage', 'sessionStorage'] as const) {
    try {
      purge(globalThis[kind], keep)
    } catch {
      /* Storage that cannot be read holds nothing to remove. */
    }
  }
}
