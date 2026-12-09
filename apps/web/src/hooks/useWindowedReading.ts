import { useCallback, type RefObject } from 'react'
import { requestTranscriptRow } from '../components/transcriptWindow.ts'

interface Reading {
  contentRef: RefObject<HTMLDivElement | null>
  reveal: (messageId: string, offset?: number, hold?: boolean) => void
  show: (sessionId: string, messageId?: string) => void
}

const present = (content: RefObject<HTMLDivElement | null>, messageId: string) =>
  content.current?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`) != null

/** Runs `then` once React has drawn the turn just asked for: its update is flushed before the next microtask. */
function afterMount(content: RefObject<HTMLDivElement | null>, messageId: string, then: () => void): void {
  queueMicrotask(() => {
    if (present(content, messageId) || typeof requestAnimationFrame === 'undefined') then()
    else requestAnimationFrame(then)
  })
}

/**
 * The reading position with `reveal` and `show` that reach a row in a turn a long transcript has windowed out: the turn
 * is mounted first (`requestTranscriptRow`), then the row is shown as before. A `show` for a session not yet open asks
 * ahead, so the turn is there when that transcript first draws.
 */
export function useWindowedReading<T extends Reading>(reading: T): T {
  const { contentRef, reveal: revealNow, show: showNow } = reading
  const reveal = useCallback(
    (messageId: string, offset?: number, hold?: boolean) => {
      if (!present(contentRef, messageId) && requestTranscriptRow(messageId))
        afterMount(contentRef, messageId, () => revealNow(messageId, offset, hold))
      else revealNow(messageId, offset, hold)
    },
    [contentRef, revealNow],
  )
  const show = useCallback(
    (sessionId: string, messageId?: string) => {
      if (messageId !== undefined && !present(contentRef, messageId) && requestTranscriptRow(messageId))
        afterMount(contentRef, messageId, () => showNow(sessionId, messageId))
      else showNow(sessionId, messageId)
    },
    [contentRef, showNow],
  )
  return { ...reading, reveal, show }
}
