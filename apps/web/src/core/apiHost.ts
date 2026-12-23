const HOST_ID_RE = /^[a-z2-7]{52}$/u

export const isHostId = (value: unknown): value is string => typeof value === 'string' && HOST_ID_RE.test(value)

/**
 * Which Host a request goes to. `null` is the Host this page was served by (`/link/api/*`, the page's own credential).
 * A `hostId` is another computer reached through the desktop app's main process (`/link/hosts/<hostId>/api/*`), which
 * holds that computer's credential and pinned certificate. There is no "current computer": every request names its Host.
 */
export type HostTarget = string | null

/**
 * What a native bridge or a frame address needs to know of a Host: whether it is the page's own, and which other
 * computer otherwise. Every `HostApi` is one.
 */
export interface HostRef {
  readonly hostId: string | null
  readonly own: boolean
}

/**
 * The name a Host's records in this page's storage are kept under: the page's own origin for its own Host, and the origin
 * a window of its own would have (`latch://h-<hostId>`) for another computer in the unified shell. Each computer then
 * keeps its own drafts, selection and unanswered writes, and "forget the other devices of this origin" never reaches
 * another computer's.
 */
export function storageScope(host: HostRef): string {
  if (!host.own && host.hostId !== null) return `latch://h-${host.hostId}`
  return typeof location === 'undefined' ? '' : location.origin
}

/** The marks `download` adds: main answers such a request as an attachment of plain bytes (desktop `proxy.cjs`). */
const DOWNLOAD_MARK = 'latch-download=1'

/**
 * The address of `path` on one Host. The IDs in a path to another computer are that computer's own words: one with `..`
 * in it would lead the request, body and all, to this Mac's API. Such a path is asked of that computer as one it lacks.
 */
export function hostApiUrl(target: HostTarget, path: string, options: { download?: boolean } = {}): string {
  if (target !== null && !isHostId(target)) throw new TypeError('Invalid host')
  const clean = path.replace(/^\/+/u, '')
  if (target === null) return `/link/api/${clean}`
  const mark = options.download ? `${clean.includes('?') ? '&' : '?'}${DOWNLOAD_MARK}` : ''
  const home = `/link/hosts/${target}/api/`
  const url = `${home}${clean}${mark}`
  // Read as the browser will read it: `%2e`, a backslash or a tab make the same step up as `..`.
  const { pathname } = new URL(url, typeof location === 'undefined' ? 'latch://app' : location.origin)
  return pathname.startsWith(home) ? url : `${home}invalid-path`
}
