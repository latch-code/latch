import { createContext, memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Quote } from 'lucide-react'
import { Button } from '@latch-code/ui'
import { defineCopy, useLocale } from '../core/i18n.ts'
import {
  matchesReplySelection,
  quoteAtSelection,
  replyTextAt,
  selectionBoxAtReply,
  type ReplyQuote,
  type SelectionBox,
} from './replyQuote.ts'

export const QUOTE_COPY = defineCopy(
  {
    quote: '引用这句话',
    source: '查看引用原文',
    sourceFor: (excerpt: string) => `查看引用原文：${excerpt}`,
  },
  {
    quote: 'Quote selection',
    source: 'View quoted passage',
    sourceFor: (excerpt: string) => `View quoted passage: ${excerpt}`,
  },
)
export const ReplyQuoteSource = createContext<{ id: string; open(quote: ReplyQuote): void } | undefined>(undefined)

const EDGE_MARGIN = 8
const ACTION_GAP = 8

function placeAction(element: HTMLDivElement, box: SelectionBox): void {
  const width = element.offsetWidth || 116
  const height = element.offsetHeight || 28
  const minTop = Math.max(EDGE_MARGIN, (box.scrollerRect?.top ?? 0) + 6)
  const maxBottom = Math.min(window.innerHeight - EDGE_MARGIN, (box.scrollerRect?.bottom ?? window.innerHeight) - 6)
  const minLeft = Math.max(EDGE_MARGIN, (box.scrollerRect?.left ?? 0) + EDGE_MARGIN)
  const maxLeft = Math.max(minLeft, Math.min(window.innerWidth - EDGE_MARGIN, box.scrollerRect?.right ?? window.innerWidth) - width)
  const offscreen = box.rect.height === 0 || box.rect.bottom < minTop || box.rect.top > maxBottom
  if (offscreen) {
    element.dataset.offscreen = ''
    return
  }
  delete element.dataset.offscreen
  const aboveTop = box.rect.top - height - ACTION_GAP
  const belowTop = box.rect.bottom + ACTION_GAP
  const placeBelow = aboveTop < minTop && belowTop + height <= maxBottom
  const top = placeBelow ? belowTop : Math.max(minTop, Math.min(aboveTop, maxBottom - height))
  const anchor = placeBelow ? box.lastRect : box.firstRect
  const centerX = anchor.left + anchor.width / 2 - width / 2
  const left = Math.max(minLeft, Math.min(centerX, maxLeft))
  element.style.transform = `translate3d(${String(Math.round(left))}px, ${String(Math.round(top))}px, 0)`
}

export const ReplyQuoteControl = memo(function ReplyQuoteControl({
  sessionId,
  insert,
}: {
  sessionId: string
  insert(quote: ReplyQuote): void
}) {
  useLocale()
  const [selected, setSelected] = useState<{ quote: ReplyQuote; box: SelectionBox }>()
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const action = useRef<HTMLDivElement>(null)

  useEffect(() => {
    type Gesture = number | 'touch' | 'Shift' | 'a'
    let selecting: Gesture | undefined
    let initial: ReplyQuote | undefined
    const dismiss = () => {
      selecting = undefined
      initial = undefined
      if (selectedRef.current !== undefined) setSelected(undefined)
    }
    const begin = (target: EventTarget | null, gesture: Gesture | undefined) => {
      if (target instanceof Node && action.current?.contains(target)) return
      dismiss()
      if (gesture !== undefined && replyTextAt(target)) {
        selecting = gesture
        initial = quoteAtSelection(sessionId)?.quote
      }
    }
    const finish = (gesture: Gesture) => {
      if (selecting !== gesture) return
      const next = quoteAtSelection(sessionId)
      selecting = undefined
      const changed =
        !initial
        || !next
        || initial.messageId !== next.quote.messageId
        || initial.offset !== next.quote.offset
        || initial.text !== next.quote.text
      setSelected(next && changed ? next : undefined)
      initial = undefined
    }
    const onSelectionChange = () => {
      if (selecting !== undefined) {
        // Selecting the same passage again counts once the gesture has moved off its original range.
        if (initial && !matchesReplySelection(initial)) initial = undefined
        return
      }
      const current = selectedRef.current
      if (!current) return
      if (!matchesReplySelection(current.quote)) {
        setSelected(undefined)
        return
      }
      const box = selectionBoxAtReply()
      if (box && action.current) placeAction(action.current, box)
      else if (!box) setSelected(undefined)
    }
    const listeners = new AbortController()
    const events = { capture: true, passive: true, signal: listeners.signal }
    window.addEventListener(
      'pointerdown',
      event => begin(event.target, event.isPrimary && event.button === 0 ? event.pointerId : undefined),
      events,
    )
    window.addEventListener('pointerup', event => finish(event.pointerId), events)
    window.addEventListener(
      'pointercancel',
      event => {
        if (selecting === event.pointerId) dismiss()
      },
      events,
    )
    // On touch screens the browser can cancel the pointer when it takes over a long press, before the finger lifts.
    window.addEventListener('touchstart', event => begin(event.target, event.touches.length === 1 ? 'touch' : undefined), events)
    window.addEventListener(
      'touchend',
      event => {
        if (!event.touches.length) finish('touch')
      },
      events,
    )
    window.addEventListener('touchcancel', dismiss, events)
    window.addEventListener(
      'keydown',
      event => {
        if (event.key === 'Escape' && selectedRef.current) {
          dismiss()
          return
        }
        if (selecting !== undefined || event.isComposing) return
        if (event.target instanceof Element && event.target.closest('input, textarea, button, a[href], [contenteditable="true"]')) return
        const extend = event.shiftKey && /^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/u.test(event.key)
        const all = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a'
        if (extend || all) begin(document.getSelection()?.anchorNode ?? event.target, extend ? 'Shift' : 'a')
      },
      events,
    )
    window.addEventListener(
      'keyup',
      event => {
        if (event.key === 'Shift') finish('Shift')
        if (event.key.toLowerCase() === 'a') finish('a')
      },
      events,
    )
    window.addEventListener('blur', dismiss, { signal: listeners.signal })
    document.addEventListener('selectionchange', onSelectionChange, events)
    return () => listeners.abort()
  }, [sessionId])

  const shown = selected !== undefined && selected.quote.sessionId === sessionId

  useLayoutEffect(() => {
    if (shown && action.current && selected) placeAction(action.current, selected.box)
  }, [shown, selected])

  // Attach scroll/resize listeners only while the floating quote button is actually visible,
  // coalesced to a single animation frame with direct DOM positioning (zero React re-renders).
  useEffect(() => {
    if (!shown) return
    let frame = 0
    const reposition = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        const element = action.current
        if (!element) return
        const box = selectionBoxAtReply()
        if (!box) {
          setSelected(undefined)
          return
        }
        placeAction(element, box)
      })
    }
    const listeners = new AbortController()
    const events = { capture: true, passive: true, signal: listeners.signal }
    window.addEventListener('scroll', reposition, events)
    window.addEventListener('resize', reposition, events)
    return () => {
      listeners.abort()
      if (frame) cancelAnimationFrame(frame)
    }
  }, [shown])

  if (!shown) return null
  return (
    <div ref={action} className="reply-quote-action">
      <Button
        variant="outline"
        size="xs"
        icon={Quote}
        onMouseDown={event => event.preventDefault()}
        onClick={() => {
          insert(selected.quote)
          setSelected(undefined)
        }}>
        {QUOTE_COPY.quote}
      </Button>
    </div>
  )
})
