import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { holdsOlder, type TaskDetail } from '@latch-code/protocol'
import { Skeleton, Spinner, isWidthResizing, watchLayoutMoving } from '@latch-code/ui'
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
import { readAfterCommit } from '../hooks/sharedResize.ts'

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
/** Give a nearby Host a chance to fill a short first frame. Never make reading the tail depend on a slow older page. */
const FIRST_FILL_MS = 120
/** Safety bound on consecutive fill reads before the viewport has grown past one screen. */
const MAX_FILL_PAGES = 32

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
      if (sessionId !== id) return
      const held = holdAnchor(trimming)
      if (trimming || followingTop.current === null) followingTop.current = held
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
    if (!refresh) followingTop.current = null
    committed.current = id && detail ? { id, authority, rows: refresh ?? detail, start } : null
  }, [id, authority, refresh, detail, start])
  return refresh
}

/**
 * Whether the rows held fill the pane, by their real height: a turn out of view stands at a guess. Turns are drawn from
 * the newest up and only until the pane is full, since drawing every turn held costs more than the rest of opening.
 */
function fillsPane(scroller: HTMLElement): boolean {
  const drawn: Element[] = []
  const turns = scroller.querySelectorAll('[data-turn]')
  let room = scroller.clientHeight
  for (let index = turns.length - 1; index >= 0 && room > 0; index--) {
    const turn = turns[index]!
    if (!turn.hasAttribute('data-drawn')) {
      turn.setAttribute('data-drawn', '')
      drawn.push(turn)
    }
    room -= turn.getBoundingClientRect().height
  }
  const full = room <= 0 || scroller.scrollHeight > scroller.clientHeight + 1
  for (const turn of drawn) turn.removeAttribute('data-drawn')
  return full
}

/**
 * Reads older whole turns while the reader is near the top of a session that holds only its newest pages
 * (docs/STREAMING.md#分段读取历史). A slow first page fills in above an already readable tail. Once the pane is full,
 * at most three more pages are read before the next gesture. A failed read reveals the rows held and offers a retry.
 */
export function useOlderHistory(
  detail: TaskDetail | null,
  reading: Reading,
  visible: boolean,
  authority: string,
  /** The rows were here when the session was opened: they are drawn with the click, and what precedes them fills in above. */
  held = false,
) {
  const sessionId = detail?.summary.id ?? null
  const older = holdsOlder(detail)
  const start = detail?.history?.start
  const load = useHistoryLoad(sessionId)
  const scroller = reading.containerRef
  const refresh = useDisplayedRows(detail, authority, load.failed, reading)
  const refreshing = refresh !== undefined
  const anchor = refresh?.anchor
  const chain = useRef(0)
  const fillReads = useRef(0)
  /** The session whose rows have filled the pane once, or are all there: it does not go back to waiting. */
  const presented = useRef<string | null>(null)
  /** The session whose rows do not fill the pane yet. The ref is what the state was last set to. */
  const [short, setShort] = useState<string | null>(null)
  const waits = useRef<string | null>(null)
  const [aligned, setAligned] = useState<string | null>(null)
  if (aligned !== null && aligned !== sessionId) setAligned(null)
  const alignLatest = sessionId !== null && aligned === sessionId
  const preparing = visible && older && !refreshing && short === sessionId && !load.failed && !alignLatest

  useLayoutEffect(() => {
    chain.current = 0
    fillReads.current = 0
    presented.current = null
  }, [sessionId])

  useLayoutEffect(() => {
    if (!preparing || sessionId === null) return undefined
    // One deadline per opening, independent of how many pages or stream updates arrive meanwhile. Keep this alignment
    // for the visit even if the last page is still short: jumping to the top would move the words under the reader.
    const present = () => {
      if (waits.current !== sessionId) return
      presented.current = sessionId
      setAligned(sessionId)
    }
    if (held) {
      present()
      return undefined
    }
    const timer = setTimeout(present, FIRST_FILL_MS)
    return () => clearTimeout(timer)
  }, [preparing, sessionId, held])

  useLayoutEffect(() => {
    if (!visible || !refreshing || sessionId === null || load.loading) return
    if (anchor) void loadHistoryUntil(sessionId, anchor)
    else void loadOlderHistory(sessionId)
  }, [visible, refreshing, sessionId, anchor, start, load.loading])

  useLayoutEffect(() => {
    const element = scroller.current
    if (!visible || !element || sessionId === null || refreshing) return
    const present = (ready: boolean) => {
      if (ready) presented.current = sessionId
      const next = presented.current === sessionId ? null : sessionId
      // Setting what is already set can still draw the conversation once more, on every message.
      if (waits.current === next) return
      waits.current = next
      setShort(next)
    }
    if (!older) {
      present(true)
      return
    }
    let frame: number | null = null
    const check = (retry = false) => {
      const height = element.clientHeight
      const full = height > 0 && (presented.current === sessionId ? element.scrollHeight > height + 1 : fillsPane(element))
      present(full || load.failed)
      if (!height) return
      if (load.loading || (load.failed && !retry) || element.scrollTop >= height * OLDER_NEAR) return
      // The scroll-ahead cap applies once the viewport is full. A tall window can need several pages just to fill it.
      if (full ? chain.current >= OLDER_CHAIN : fillReads.current >= MAX_FILL_PAGES) return
      if (full) chain.current++
      else fillReads.current++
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
      fillReads.current = 0
      if (load.failed) check(true)
      else schedule()
    }

    // Decided before paint, once the reading position is set in the same commit: before that, every reader is at the top.
    const cancel = readAfterCommit(check)
    let deferredResize = false
    const resize = new ResizeObserver(() => {
      if (isWidthResizing()) {
        deferredResize = true
        return
      }
      schedule()
    })
    const unwatchLayout = watchLayoutMoving(() => {
      if (!isWidthResizing() && deferredResize) {
        deferredResize = false
        schedule()
      }
    })
    resize.observe(element)
    if (element.firstElementChild) resize.observe(element.firstElementChild)
    element.addEventListener('scroll', schedule, { passive: true })
    for (const kind of ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const) element.addEventListener(kind, moved, { passive: true })
    return () => {
      cancel()
      unwatchLayout()
      resize.disconnect()
      element.removeEventListener('scroll', schedule)
      for (const kind of ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const) element.removeEventListener(kind, moved)
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [scroller, sessionId, older, start, load.loading, load.failed, visible, refreshing])
  return { preparing, refresh, alignLatest }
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

const SKELETON_TURNS: ReadonlyArray<{ bubble: string; lines: readonly string[] }> = [
  { bubble: '44%', lines: ['78%', '54%'] },
  { bubble: '30%', lines: ['86%', '68%', '42%'] },
  { bubble: '36%', lines: ['84%', '62%'] },
  { bubble: '52%', lines: ['90%', '74%', '48%'] },
]

/** Turns not read yet, in the column the read ones stand in. */
export function SkeletonTurns() {
  return SKELETON_TURNS.map((turn, index) => (
    <div key={index} className="older-history-turn">
      <div className="older-history-bubble">
        <Skeleton width={turn.bubble} height={36} />
      </div>
      <div className="older-history-lines">
        <Skeleton width={88} height={16} />
        {turn.lines.map((width, line) => (
          <Skeleton key={line} width={width} height={18} />
        ))}
      </div>
    </div>
  ))
}

/**
 * The top of a transcript that holds only its newest pages: one line of the same height whether it waits, reads or
 * failed. A read shows only a spinner, and only once it has taken a while: the turns it brings appear above in place.
 */
export function OlderHistoryRow({ detail }: { detail: Held }) {
  const load = useHistoryLoad(detail.summary.id)
  if (!holdsOlder(detail)) return null
  const id = detail.summary.id
  return (
    <div className="older-history" data-older-history="" role="status" aria-live="polite">
      <span className="older-history-print">{COPY.printPart(detail.history?.earlier.turns ?? 0)}</span>
      {load.loading ? (
        <span className="older-history-status">
          <Spinner size={12} />
          <span className="sr-only">{COPY.loading}</span>
        </span>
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

/** A nonempty query searches the entire rendered history. */
export const useFindWholeHistory = (detail: Held | null, searching: boolean): boolean => useWholeHistory(detail, searching)
