/**
 * Unsent chat-room text, kept for this tab so switching rooms and coming back does not lose it. Memory only: nothing is
 * written to storage, so text that looks like a credential never leaves the page. A draft belongs to one computer's
 * storage name (`storageScope`), one device there and one room, like every other draft: clearing one computer's or one
 * device's never reaches another's. Deleting a room forgets its draft; signing out, changing device, or losing sight of
 * private content forgets that computer's.
 */
const ROOM_DRAFT_LIMIT = 48
const drafts = new Map<string, string>()
const SEP = '\u0000'
const keyOf = (origin: string, deviceId: string, roomId: string): string => `${origin}${SEP}${deviceId}${SEP}${roomId}`

export function roomDraft(origin: string, deviceId: string, roomId: string): string {
  return drafts.get(keyOf(origin, deviceId, roomId)) ?? ''
}

export function rememberRoomDraft(origin: string, deviceId: string, roomId: string, text: string): void {
  const key = keyOf(origin, deviceId, roomId)
  drafts.delete(key)
  if (!text) return
  drafts.set(key, text)
  if (drafts.size > ROOM_DRAFT_LIMIT) {
    const oldest = drafts.keys().next()
    if (!oldest.done) drafts.delete(oldest.value)
  }
}

/** A deleted room's draft, whichever device of that computer wrote it. */
export function forgetRoomDraft(origin: string, roomId: string): void {
  const prefix = `${origin}${SEP}`
  const suffix = `${SEP}${roomId}`
  for (const key of drafts.keys()) if (key.startsWith(prefix) && key.endsWith(suffix)) drafts.delete(key)
}

/** The room drafts of one computer's devices, except `keep`'s: as `forgetStoredDrafts` does for stored drafts. */
export function forgetRoomDrafts(origin: string, keep?: string): void {
  const prefix = `${origin}${SEP}`
  const kept = keep === undefined ? undefined : `${prefix}${keep}${SEP}`
  for (const key of drafts.keys()) if (key.startsWith(prefix) && !(kept && key.startsWith(kept))) drafts.delete(key)
}
