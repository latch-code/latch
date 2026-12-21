import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { holdsOlder, type TaskDetail } from '@latch-code/protocol'
import { requestTranscriptRow } from '../components/transcriptWindow.ts'
import { holdsMessage, loadHistoryUntil } from '../core/sessionHistory.ts'

interface Reading {
  contentRef: RefObject<HTMLDivElement | null>
  reveal: (messageId: string, offset?: number, hold?: boolean, mark?: boolean) => void
  show: (sessionId: string, messageId?: string) => void
}

type Held = Pick<TaskDetail, 'summary' | 'messages' | 'history'>

const present = (content: RefObject<HTMLDivElement | null>, messageId: string, mark = false) =>
  content.current?.querySelector(
    mark
      ? `[data-new-mark="${CSS.escape(messageId)}"], [data-message-id="${CSS.escape(messageId)}"]`
      : `[data-message-id="${CSS.escape(messageId)}"]`,
  ) != null

/** Runs `then` once React has drawn the turn just asked for: its update is flushed before the next microtask. */
function afterMount(content: RefObject<HTMLDivElement | null>, messageId: string, then: () => void, mark = false): void {
  queueMicrotask(() => {
    if (present(content, messageId, mark) || typeof requestAnimationFrame === 'undefined') then()
    else requestAnimationFrame(then)
  })
}

/** Runs `then` once older history just read is drawn, its row's turn mounted, for a few frames at most. */
function whenDrawn(content: RefObject<HTMLDivElement | null>, messageId: string, then: () => void, frames = 8): void {
  if (present(content, messageId) || frames <= 0 || typeof requestAnimationFrame === 'undefined') then()
  else if (requestTranscriptRow(messageId)) afterMount(content, messageId, then)
  else requestAnimationFrame(() => whenDrawn(content, messageId, then, frames - 1))
}

/**
 * The reading position with `reveal` and `show` that reach a row in a turn a long transcript has windowed out: the turn
 * is mounted first (`requestTranscriptRow`), then the row is shown as before. A `show` for a session not yet open asks
 * ahead, so the turn is there when that transcript first draws. With `detail`, a row in older history than the pages
 * held is read first (docs/STREAMING.md#分段读取历史), also for a session opened by the `show`.
 */
export function useWindowedReading<T extends Reading>(reading: T, detail?: Held | null): T {
  const { contentRef, reveal: revealNow, show: showNow } = reading
  const held = useRef(detail)
  held.current = detail
  /** A `show` of a row in a session not yet open: checked against its history once its detail arrives. */
  const pending = useRef<{ sessionId: string; messageId: string } | null>(null)
  /** Whether `messageId` is in older history of the open session than it holds; reads up to it and then calls `then`. */
  const older = useCallback(
    (sessionId: string, messageId: string, then: () => void): boolean => {
      const current = held.current
      if (!current || current.summary.id !== sessionId || !holdsOlder(current) || holdsMessage(current, messageId)) return false
      void loadHistoryUntil(sessionId, messageId).then(found => {
        if (found && held.current?.summary.id === sessionId) whenDrawn(contentRef, messageId, then)
      })
      return true
    },
    [contentRef],
  )
  const reveal = useCallback(
    (messageId: string, offset?: number, hold?: boolean, mark?: boolean) => {
      const invoke = () => (mark === undefined ? revealNow(messageId, offset, hold) : revealNow(messageId, offset, hold, mark))
      if (present(contentRef, messageId, mark)) invoke()
      else if (requestTranscriptRow(messageId)) afterMount(contentRef, messageId, invoke, mark)
      else {
        const sessionId = held.current?.summary.id
        if (!sessionId || !older(sessionId, messageId, invoke)) invoke()
      }
    },
    [contentRef, revealNow, older],
  )
  const show = useCallback(
    (sessionId: string, messageId?: string) => {
      pending.current = null
      if (messageId !== undefined && !present(contentRef, messageId) && requestTranscriptRow(messageId))
        afterMount(contentRef, messageId, () => showNow(sessionId, messageId))
      else if (messageId !== undefined && older(sessionId, messageId, () => showNow(sessionId, messageId))) return
      else {
        if (messageId !== undefined && held.current?.summary.id !== sessionId) pending.current = { sessionId, messageId }
        showNow(sessionId, messageId)
      }
    },
    [contentRef, showNow, older],
  )
  const openedId = detail?.summary.id
  const openedOlder = holdsOlder(detail)
  useEffect(() => {
    const wanted = pending.current
    if (!wanted || openedId !== wanted.sessionId) return
    pending.current = null
    if (openedOlder) older(wanted.sessionId, wanted.messageId, () => showNow(wanted.sessionId, wanted.messageId))
  }, [openedId, openedOlder, older, showNow])
  return { ...reading, reveal, show }
}
