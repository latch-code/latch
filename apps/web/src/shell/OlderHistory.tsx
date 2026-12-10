import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { holdsOlder, type TaskDetail } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import { loadAllHistory, loadOlderHistory, onOlderRows, useHistoryLoad, useWholeHistory } from '../core/sessionHistory.ts'

const COPY = defineCopy(
  {
    loading: '正在载入更早的消息…',
    failed: '没能载入更早的消息。',
    retry: '重试',
    more: '载入更早的消息',
    printFailed: '没能载入全部历史，这次没有打印。请稍后再试。',
    printPart: (turns: number) => `这份打印不含更早的 ${turns} 轮对话。用 ⌘P 或 Ctrl+P 打印可先载入全部历史。`,
  },
  {
    loading: 'Loading earlier messages…',
    failed: 'Couldn’t load earlier messages.',
    retry: 'Retry',
    more: 'Load earlier messages',
    printFailed: 'Couldn’t load the whole history, so nothing was printed. Try again in a moment.',
    printPart: (turns: number) =>
      `This printout leaves out ${turns} earlier ${turns === 1 ? 'turn' : 'turns'}. Print with ⌘P or Ctrl+P to load the whole history first.`,
  },
)

/** How near the top, in viewports, the reader is when the next older page is read. */
export const OLDER_NEAR = 1.25
/** Older pages read one after another without the reader moving, at most. */
export const OLDER_CHAIN = 3
/** How long a session opened on a page shorter than its window waits, undrawn, for the page before it. */
export const OLDER_FILL_MS = 200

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

  useLayoutEffect(() => {
    chain.current = 0
  }, [sessionId])
  // A session opened on a newest page that does not fill its window would be drawn short and then filled from above.
  // Its first frame is laid out undrawn, which is when the turns in view have their own heights; one that is short asks
  // for the page before it and waits for it, for a moment at most.
  const opened = useRef<string | null>(null)
  const filling = useRef<{ sessionId: string; start: number | undefined; timer: ReturnType<typeof setTimeout>; frame: number } | null>(null)
  useLayoutEffect(() => {
    const element = scroller.current
    const shown = () => {
      if (!filling.current) return
      clearTimeout(filling.current.timer)
      cancelAnimationFrame(filling.current.frame)
      filling.current = null
      scroller.current?.removeAttribute('data-filling')
    }
    const waiting = filling.current
    if (waiting && (waiting.sessionId !== sessionId || waiting.start !== start || !older || load.failed)) shown()
    if (sessionId === null) opened.current = null
    if (!element || sessionId === null || opened.current === sessionId) return
    opened.current = sessionId
    if (!older || load.failed) return
    element.setAttribute('data-filling', '')
    const measure = () => {
      const now = filling.current
      if (!now || now.sessionId !== sessionId) return
      if (element.clientHeight <= 0 || element.scrollHeight > element.clientHeight + 1) return shown()
      chain.current = 1
      void loadOlderHistory(sessionId)
    }
    filling.current = {
      sessionId,
      start,
      timer: setTimeout(shown, OLDER_FILL_MS),
      frame: requestAnimationFrame(() => {
        if (filling.current?.sessionId === sessionId) filling.current.frame = requestAnimationFrame(measure)
      }),
    }
  }, [scroller, sessionId, start, older, load.failed])
  useEffect(
    () => () => {
      if (!filling.current) return
      clearTimeout(filling.current.timer)
      cancelAnimationFrame(filling.current.frame)
      filling.current = null
    },
    [],
  )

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
}

/**
 * Printing prints what is drawn, so a session holding only its newest pages reads the rest first: the print shortcut
 * waits for it and prints only once every page is in and the same session is still open; a failed read prints nothing
 * and says so. A print started otherwise (a menu) cannot wait: it starts the reading for the next one, and the paper
 * says how many turns it leaves out (`OlderHistoryRow`).
 */
export function usePrintWholeHistory(detail: Held | null, onFailed: (text: string) => void): void {
  const sessionId = detail?.summary.id ?? null
  const older = holdsOlder(detail)
  const open = useRef<string | null>(sessionId)
  open.current = sessionId
  const failed = useRef(onFailed)
  failed.current = onFailed
  const pending = useRef<string | null>(null)
  useEffect(
    () => () => {
      open.current = null
    },
    [],
  )
  useEffect(() => {
    if (sessionId === null || !older) return
    const key = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'p' || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      event.preventDefault()
      if (pending.current === sessionId) return
      pending.current = sessionId
      void loadAllHistory(sessionId).then(
        whole => {
          if (pending.current === sessionId) pending.current = null
          // The reader moved to another session meanwhile: that one is not what they asked to print.
          if (open.current !== sessionId) return
          if (!whole) {
            failed.current(COPY.printFailed)
            return
          }
          // After the rows read are drawn and their turns mounted for printing.
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              if (open.current === sessionId) window.print()
            }),
          )
        },
        () => {
          if (pending.current === sessionId) pending.current = null
          if (open.current === sessionId) failed.current(COPY.printFailed)
        },
      )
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
      <span className="older-history-print">{COPY.printPart(detail.history?.earlier.turns ?? 0)}</span>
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
