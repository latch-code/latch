/**
 * Central authority registry for module-scoped caches across the web client.
 * Lazy-loaded modules register a handler on load; App.tsx notifies the registry
 * synchronously whenever the authenticated authority changes or signs out,
 * without statically importing heavy downstream modules into the entry bundle.
 */
let activeAuthority: string | null | undefined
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

export function bindAllAuthorities(authority: string | null): void {
  if (authority === activeAuthority) return
  activeAuthority = authority
  for (const handler of handlers) handler(authority)
}

export function currentAuthority(): string | null {
  return activeAuthority ?? null
}
