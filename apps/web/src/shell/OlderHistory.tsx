import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { holdsOlder, type TaskDetail } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import { joinHistoryRows } from '../core/projection.ts'
import {
  holdsMessage,
  loadAllHistory,
  loadHistoryUntil,
  loadOlderHistory,
  onOlderRows,
  useHistoryLoad,
  useWholeHistory,
} from '../core/sessionHistory.ts'
import type { useReadingPosition } from '../core/useReadingPosition.ts'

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

type Held = Pick<TaskDetail, 'summary' | 'history'>
type Rows = Pick<TaskDetail, 'messages' | 'history'>
type Reading = Pick<ReturnType<typeof useReadingPosition>, 'containerRef' | 'holdAnchor' | 'getReadingMessageId'>

/**
 * Only the transcript and its rail may keep the previously drawn prefix while its replacement is read.
 * The live tail, permissions, actions and cached details always use the Host's accepted state.
 */
function useDisplayedRows(detail: TaskDetail | null, authority: string, failed: boolean, { holdAnchor, getReadingMessageId }: Reading) {
  const committed = useRef<{ id: string; authority: string; rows: Rows; start: number } | null>(null)
  const followingTop = useRef<string | null>(null)
  const id = detail?.summary.id
  useLayoutEffect(() => {
    followingTop.current = null
    if (!id) return
    return onOlderRows((sessionId, trimming) => {
      if (sessionId === id) followingTop.current = holdAnchor(trimming)
    })
  }, [id, authority, holdAnchor])
  const history = detail?.history
  const messages = detail?.messages
  const start = history?.start ?? 0
  const refresh = useMemo(() => {
    const last = committed.current
    if (!last || last.id !== id || last.authority !== authority || failed || !history?.hasOlder || !messages) return
    if (start <= (last.rows.history?.start ?? 0) || history.total < (last.rows.history?.total ?? last.rows.messages.length)) return
    // Read only as far as the reader. At the bottom one page normally fills the pane, then normal scroll-ahead applies.
    const anchor = getReadingMessageId(id) ?? followingTop.current
    if (anchor ? holdsMessage({ messages }, anchor) || !holdsMessage(last.rows, anchor) : start < last.start) return
    const joined = joinHistoryRows(last.rows, { messages, history })
    if (joined) return { messages: joined, history: last.rows.history, anchor }
  }, [id, authority, failed, messages, history, start, getReadingMessageId])
  useLayoutEffect(() => {
    committed.current = id && detail ? { id, authority, rows: refresh ?? detail, start } : null
  }, [id, authority, refresh, detail, start])
  return refresh
}

/**
 * Reads older whole turns while the reader is near the top of a session that holds only its newest pages
 * (docs/STREAMING.md#分段读取历史). Prepares the first viewport before showing it. Once it is full,
 * at most three more pages are read before the next gesture. A failed read reveals the rows held and offers a retry.
 */
export function useOlderHistory(detail: TaskDetail | null, reading: Reading, visible: boolean, authority: string) {
  const sessionId = detail?.summary.id ?? null
  const older = holdsOlder(detail)
  const start = detail?.history?.start
  const load = useHistoryLoad(sessionId)
  const scroller = reading.containerRef
  const refresh = useDisplayedRows(detail, authority, load.failed, reading)
  const refreshing = refresh !== undefined
  const anchor = refresh?.anchor
  const chain = useRef(0)
  const [presented, setPresented] = useState<string | null>(null)
  const preparing = visible && older && !refreshing && presented !== sessionId && !load.failed

  useLayoutEffect(() => {
    chain.current = 0
    setPresented(null)
  }, [sessionId])

  useLayoutEffect(() => {
    if (!visible || !refreshing || sessionId === null || load.loading) return
    if (anchor) void loadHistoryUntil(sessionId, anchor)
    else void loadOlderHistory(sessionId)
  }, [visible, refreshing, sessionId, anchor, start, load.loading])

  useLayoutEffect(() => {
    const element = scroller.current
    if (!visible || !element || sessionId === null || refreshing) return
    if (!older) {
      setPresented(sessionId)
      return
    }
    let frame: number | null = null
    const check = (retry = false) => {
      const height = element.clientHeight
      if (!height) return
      const fits = element.scrollHeight <= height + 1
      if (!fits || load.failed) setPresented(sessionId)
      if (load.loading || (load.failed && !retry) || element.scrollTop >= height * OLDER_NEAR) return
      // The scroll-ahead cap applies once the viewport is full. A tall window can need several pages just to fill it.
      if (!fits && chain.current >= OLDER_CHAIN) return
      chain.current++
      void loadOlderHistory(sessionId)
    }
    const schedule = () => {
      if (frame === null)
        frame = requestAnimationFrame(() => {
          frame = null
          check()
        })
    }
    const moved = () => {
      chain.current = 0
      if (load.failed) check(true)
      else schedule()
    }

    // Decide before paint whether this page is ready. A cold short page keeps the same loading surface as the detail
    // request until the actual viewport is full, or until the Host confirms the beginning of the conversation.
    check()
    const resize = new ResizeObserver(schedule)
    resize.observe(element)
    if (element.firstElementChild) resize.observe(element.firstElementChild)
    element.addEventListener('scroll', schedule, { passive: true })
    for (const kind of ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const) element.addEventListener(kind, moved, { passive: true })
    return () => {
      resize.disconnect()
      element.removeEventListener('scroll', schedule)
      for (const kind of ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const) element.removeEventListener(kind, moved)
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [scroller, sessionId, older, start, load.loading, load.failed, visible, refreshing])
  return { preparing, refresh }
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
  useEffect(() => {
    open.current = sessionId
    return () => {
      // Gone, or off stage: what is on the page now is not what was asked for.
      open.current = null
    }
  }, [sessionId])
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
