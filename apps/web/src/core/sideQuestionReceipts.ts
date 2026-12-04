const LIFETIME_MS = 7 * 24 * 60 * 60_000
const PREFIX = 'latch.side-question-receipt.'

/** A pending receipt is only a request identity. The question, quote and answer never enter browser storage here. */
interface SideQuestionReceipt {
  id: string
  expiresAt: number
}

const memory = new Map<string, SideQuestionReceipt>()

export const sideQuestionReceiptKey = (device: string, session: string) =>
  PREFIX + encodeURIComponent(device) + '.' + encodeURIComponent(session)

function parse(raw: string | null): SideQuestionReceipt | undefined {
  if (!raw) return undefined
  try {
    const value: unknown = JSON.parse(raw)
    if (
      value
      && typeof value === 'object'
      && 'id' in value
      && 'expiresAt' in value
      && typeof value.id === 'string'
      && /^[A-Za-z0-9_-]{1,160}$/u.test(value.id)
      && typeof value.expiresAt === 'number'
      && value.expiresAt > Date.now()
    )
      return { id: value.id, expiresAt: value.expiresAt }
  } catch {
    /* A malformed receipt cannot be retried. */
  }
  return undefined
}

export function sideQuestionReceipt(key: string): string | undefined {
  const volatile = memory.get(key)
  if (volatile && volatile.expiresAt > Date.now()) return volatile.id
  memory.delete(key)
  try {
    return parse(localStorage.getItem(key))?.id
  } catch {
    return undefined
  }
}

export async function claimSideQuestionReceipt(key: string, id: string, retry: boolean): Promise<boolean> {
  const claim = () => {
    const previous = sideQuestionReceipt(key)
    if (previous || retry) return previous === id
    const value = { id, expiresAt: Date.now() + LIFETIME_MS }
    try {
      for (let index = localStorage.length - 1; index >= 0; index--) {
        const stale = localStorage.key(index)
        if (stale?.startsWith(PREFIX) && !parse(localStorage.getItem(stale))) localStorage.removeItem(stale)
      }
      localStorage.setItem(key, JSON.stringify(value))
    } catch {
      memory.set(key, value)
    }
    return true
  }
  return navigator.locks?.request ? navigator.locks.request(key, claim) : claim()
}

export async function settleSideQuestionReceipt(key: string, id: string): Promise<void> {
  const settle = () => {
    if (sideQuestionReceipt(key) !== id) return
    memory.delete(key)
    try {
      localStorage.removeItem(key)
    } catch {
      /* The in-memory receipt has already been cleared. */
    }
  }
  if (navigator.locks?.request) await navigator.locks.request(key, settle)
  else settle()
}
