/**
 * Unsent chat-room text, kept for this tab so switching rooms and coming back does not lose it. Memory only: nothing is
 * written to storage, so text that looks like a credential never leaves the page. Keys carry the Host scope, so
 * another computer's room never sees it. Deleting a room forgets its draft; signing out or changing device forgets all.
 */
const ROOM_DRAFT_LIMIT = 48
const drafts = new Map<string, string>()
const keyOf = (scope: string, roomId: string): string => `${scope}\u0000${roomId}`

export function roomDraft(scope: string, roomId: string): string {
  return drafts.get(keyOf(scope, roomId)) ?? ''
}

export function rememberRoomDraft(scope: string, roomId: string, text: string): void {
  const key = keyOf(scope, roomId)
  drafts.delete(key)
  if (!text) return
  drafts.set(key, text)
  if (drafts.size > ROOM_DRAFT_LIMIT) {
    const oldest = drafts.keys().next()
    if (!oldest.done) drafts.delete(oldest.value)
  }
}

export function forgetRoomDraft(scope: string, roomId: string): void {
  drafts.delete(keyOf(scope, roomId))
}

export function forgetRoomDrafts(): void {
  drafts.clear()
}
