/** How large one stored session is: counts only, for `GET /link/api/traffic`. */
export interface SessionSize {
  /** The driver's opaque session ID. */
  sessionId: string
  /** Of its file, as last read or written. */
  bytes: number
  /** Message rows, tool rows included; a subagent's steps are not rows of their own. */
  messages: number
}

/** What a driver of this repository tells of its sessions without reading them. Not part of the plugin SDK's `Bridge`. */
export interface SizedBridge {
  /** The `limit` largest by stored bytes, largest first. */
  largestSessions(limit: number): SessionSize[]
  /** False only when it is known that no row of the session has an attachment. */
  mayHaveAttachments(sessionId: string): boolean
}

export function isSizedBridge(bridge: object): bridge is SizedBridge {
  return 'largestSessions' in bridge && typeof bridge.largestSessions === 'function'
}

/**
 * Reads lengths only and walks no session: on a machine short of memory, touching every row of the largest sessions
 * would bring them back from swap and stall the Host that is being asked why it stalls. `rows`: how many a session has.
 */
export function largestSessions(
  bytes: ReadonlyMap<string, number>,
  tasks: Readonly<Record<string, unknown>>,
  limit: number,
  rows: (sessionId: string) => number,
): SessionSize[] {
  return [...bytes]
    .filter(([id]) => Object.hasOwn(tasks, id))
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([sessionId, size]) => ({ sessionId, bytes: size, messages: rows(sessionId) }))
}
