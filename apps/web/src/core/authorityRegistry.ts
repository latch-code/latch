/**
 * Central authority registry for module-scoped caches across the web client.
 * Lazy-loaded modules register a handler on load; App.tsx notifies the registry
 * synchronously whenever the authenticated authority changes or signs out,
 * without statically importing heavy downstream modules into the entry bundle.
 */
let activeAuthority: string | null | undefined
let ownAuthority: string | null | undefined
/** Each other computer's own authority, by whatever names it; `peerEpoch` moves when one leaves or changes. */
let peers: ReadonlySet<string> = new Set()
let peerEpoch = 0
const handlers = new Set<(authority: string | null) => void>()

export function registerAuthorityHandler(handler: (authority: string | null) => void): () => void {
  handlers.add(handler)
  if (activeAuthority !== undefined) handler(activeAuthority)
  return () => {
    handlers.delete(handler)
  }
}

export function registerAuthorityCleanup(cleanup: () => void): () => void {
  return registerAuthorityHandler(() => {
    cleanup()
  })
}

function publish(): void {
  if (ownAuthority === undefined) return
  const authority = ownAuthority === null ? null : peerEpoch > 0 ? `${ownAuthority}\n${peerEpoch}` : ownAuthority
  if (authority === activeAuthority) return
  activeAuthority = authority
  for (const handler of handlers) handler(authority)
}

/** The page's own Host, device and scopes; `null` when signed out, which also forgets every other computer's. */
export function bindAllAuthorities(authority: string | null): void {
  if (authority === null) peers = new Set()
  ownAuthority = authority
  publish()
}

/**
 * The other computers the unified shell holds live, each with its own Host, device and scopes (the desktop app only).
 * A computer leaving, or changing what this Mac may do there, clears every cache, the same as for the page's own. One
 * that joins has nothing cached yet, so what this Mac is reading and showing stays.
 */
export function bindPeerAuthorities(authorities: readonly string[]): void {
  const next = new Set(authorities)
  const lost = [...peers].some(authority => !next.has(authority))
  peers = next
  if (!lost) return
  peerEpoch += 1
  publish()
}

export function currentAuthority(): string | null {
  return activeAuthority ?? null
}
