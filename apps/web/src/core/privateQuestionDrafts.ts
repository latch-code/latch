import type { AppSnapshot } from '@latch-code/protocol'

type Reader = Pick<AppSnapshot['device'], 'id' | 'dataScope' | 'scopes'>
interface Scope {
  deviceId: string
  prefix: string
  controller: AbortController
  current(): boolean
}

const scopes = new Map<string, Scope>()

/** Invalidate private replies before publishing a narrower snapshot, even when no session is mounted. */
export function bindPrivateQuestionDrafts(origin: string, device?: Reader): void {
  const owner = device?.dataScope === 'all' && device.scopes.includes('view') && device.scopes.includes('run') ? device.id : undefined
  const previous = scopes.get(origin)
  if (previous && previous.deviceId === owner && previous.current()) return
  scopes.delete(origin)
  previous?.controller.abort()

  const base = `latch.private-questions.${origin}.`
  const prefix = owner && `${base}${owner}.`
  const marker = `latch.private-questions-epoch.${origin}`
  try {
    // A window which hasn't received the new snapshot yet cannot put the old text back after re-grant.
    if (!owner) localStorage.removeItem(marker)
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i)
      if (key?.startsWith(base) && (!prefix || !key.startsWith(prefix))) localStorage.removeItem(key)
    }
    if (!owner || !prefix) return
    let epoch = localStorage.getItem(marker)
    if (!epoch?.startsWith(`${owner}.`)) {
      epoch = `${owner}.${crypto.randomUUID()}`
      localStorage.setItem(marker, epoch)
    }
    const controller = new AbortController()
    scopes.set(origin, {
      deviceId: owner,
      prefix,
      controller,
      current() {
        try {
          return !controller.signal.aborted && localStorage.getItem(marker) === epoch
        } catch {
          return false
        }
      },
    })
  } catch {
    // No durable permission marker means no private answer may be persisted.
  }
}

export function privateQuestionScope(origin: string, deviceId: string) {
  const scope = scopes.get(origin)
  return scope?.deviceId === deviceId && scope.current() ? scope : undefined
}
