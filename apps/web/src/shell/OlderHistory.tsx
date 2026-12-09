import { useEffect, useRef, type RefObject } from 'react'
import { holdsOlder, type TaskDetail } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import { loadAllHistory, loadOlderHistory, onOlderRows, useHistoryLoad, useWholeHistory } from '../core/sessionHistory.ts'

const COPY = defineCopy(
  {
    loading: '正在载入更早的消息…',
    failed: '没能载入更早的消息。',
    retry: '重试',
    more: '载入更早的消息',
  },
  {
    loading: 'Loading earlier messages…',
    failed: 'Couldn’t load earlier messages.',
    retry: 'Retry',
    more: 'Load earlier messages',
  },
)

/** How near the top, in viewports, the reader is when the next older page is read. */
export const OLDER_NEAR = 1.25
/** Older pages read one after another without the reader moving, at most. */
export const OLDER_CHAIN = 3

type Held = Pick<TaskDetail, 'summary' | 'history'>

/**
 * Reads older whole turns while the reader is near the top of a session that holds only its newest pages
 * (docs/STREAMING.md#分段读取历史). A few pages in a row at most; the reader's next move reads on. A failed read keeps
 * every row and is tried again on the next scroll. `holdAnchor` keeps the row read in place as rows go in above it.
 */
export function useOlderHistory(detail: Held | null, scroller: RefObject<HTMLElement | null>, holdAnchor: () => void): void {
  const sessionId = detail?.summary.id ?? null
  const older = holdsOlder(detail)
  const start = detail?.history?.start
  const load = useHistoryLoad(sessionId)
  const chain = useRef(0)
  const live = useRef({ sessionId, older, loading: load.loading, failed: load.failed })
  live.current = { sessionId, older, loading: load.loading, failed: load.failed }

  useEffect(() => {
    if (sessionId === null) return
    return onOlderRows(id => {
      if (id === sessionId) holdAnchor()
    })
  }, [sessionId, holdAnchor])

  useEffect(() => {
    const element = scroller.current
    if (!element || sessionId === null || !older) return
    let frame: number | null = null
    const check = () => {
      frame = null
      const now = live.current
      if (now.sessionId !== sessionId || !now.older || now.loading || chain.current >= OLDER_CHAIN) return
      if (element.clientHeight <= 0 || element.scrollTop >= element.clientHeight * OLDER_NEAR) return
      chain.current++
      void loadOlderHistory(sessionId)
    }
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(check)
    }
    // The reader moved: reading on is theirs again, and a failed read is tried once more.
    const moved = () => {
      chain.current = 0
      schedule()
    }
    element.addEventListener('scroll', schedule, { passive: true })
    for (const kind of ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const) element.addEventListener(kind, moved, { passive: true })
    // A page just read, or a session opened near its top: look again once it is laid out.
    if (!live.current.failed) schedule()
    return () => {
      element.removeEventListener('scroll', schedule)
      for (const kind of ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const) element.removeEventListener(kind, moved)
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [scroller, sessionId, older, start, load.loading])

  useEffect(() => {
    chain.current = 0
  }, [sessionId])
}

/**
 * Printing prints what is drawn, so a session holding only its newest pages reads the rest first: the print shortcut
 * waits for it, and a print started otherwise (a menu) starts the reading for the next one.
 */
export function usePrintWholeHistory(detail: Held | null): void {
  const sessionId = detail?.summary.id ?? null
  const older = holdsOlder(detail)
  useEffect(() => {
    if (sessionId === null || !older) return
    const key = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'p' || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      event.preventDefault()
      void loadAllHistory(sessionId).then(() => {
        // After the rows read are drawn and their turns mounted for printing.
        requestAnimationFrame(() => requestAnimationFrame(() => window.print()))
      })
    }
    const before = () => void loadAllHistory(sessionId)
    window.addEventListener('keydown', key, true)
    window.addEventListener('beforeprint', before)
    return () => {
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('beforeprint', before)
    }
  }, [sessionId, older])
}

/** The top of a transcript that holds only its newest pages: the same height whether it waits, reads or failed. */
export function OlderHistoryRow({ detail }: { detail: Held }) {
  const load = useHistoryLoad(detail.summary.id)
  if (!holdsOlder(detail)) return null
  const id = detail.summary.id
  return (
    <div className="older-history" data-older-history="" role="status" aria-live="polite">
      {load.loading ? (
        <span className="older-history-text">{COPY.loading}</span>
      ) : load.failed ? (
        <>
          <span className="older-history-text">{COPY.failed}</span>
          <button type="button" className="older-history-action" onClick={() => void loadOlderHistory(id)}>
            {COPY.retry}
          </button>
        </>
      ) : (
        <button type="button" className="older-history-action" onClick={() => void loadOlderHistory(id)}>
          {COPY.more}
        </button>
      )}
    </div>
  )
}

/** In-session find searches what is drawn: with it open, the whole history is read and drawn. */
export const useFindWholeHistory = (detail: Held | null, findOpen: boolean): boolean => useWholeHistory(detail, findOpen)
