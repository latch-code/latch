import { emphasisBrackets } from '../markdown/quotedEmphasis.ts'
import { fencedParts } from './fencedParts.ts'

/** Plain text survives native Harness histories, draft recovery and message copying. Offsets address visible DOM text. */
export interface ReplyQuote {
  sessionId: string
  messageId: string
  offset: number
  text: string
}

export interface SelectionBox {
  rect: DOMRect
  firstRect: DOMRect
  lastRect: DOMRect
  scrollerRect: DOMRect | null
}

const QUOTE_PREFIX = '[引用回复 '
const QUOTE_PATTERN = /^\[引用回复 ([^/\s\]]{1,768})\/([^/\s\]]{1,768})@(\d{1,8})\]\n(> [^\n]*(?:\n> [^\n]*)*)/gmu
const NON_CONTENT_SELECTOR = 'button, [aria-hidden="true"], .message-code-head'
const BLOCK_BOUNDARY_SELECTOR = 'p, li, blockquote, pre, h1, h2, h3, h4, h5, h6, td, th, tr, div'
const REVEAL_MARGIN = 60
const REVEAL_MAX_FRAMES = 30
const HIGHLIGHT_NAME = 'latch-quote-target'
const HIGHLIGHT_DURATION_MS = 1800

export function writeReplyQuote(quote: ReplyQuote): string {
  const from = `${QUOTE_PREFIX}${encodeURIComponent(quote.sessionId)}/${encodeURIComponent(quote.messageId)}@${quote.offset}]`
  return (
    from
    + '\n'
    + quote.text
      .split('\n')
      .map(line => '> ' + line)
      .join('\n')
  )
}

export function replyQuotes(text: string): Array<{ from: number; to: number; quote: ReplyQuote }> {
  if (!text.includes(QUOTE_PREFIX)) return []
  const found: Array<{ from: number; to: number; quote: ReplyQuote }> = []
  for (const part of fencedParts(text)) {
    if (part.kind !== 'text') continue
    QUOTE_PATTERN.lastIndex = 0
    for (const match of part.text.matchAll(QUOTE_PATTERN)) {
      try {
        const quote = {
          sessionId: decodeURIComponent(match[1]!),
          messageId: decodeURIComponent(match[2]!),
          offset: Number(match[3]),
          text: match[4]!
            .split('\n')
            .map(line => line.slice(2))
            .join('\n'),
        }
        const from = part.from + match.index
        if (quote.text.length && quote.text.length <= 4000) found.push({ from, to: from + match[0].length, quote })
      } catch {
        // A hand-edited marker with an invalid escape stays ordinary text.
      }
    }
  }
  return found
}

export function replyTextAt(target: EventTarget | null): Element | null {
  const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
  const body = element?.closest('.message-text')
  // Projected Agent replies can live inside the original message, but have their own source.
  return body?.parentElement?.matches('.transcript .message-assistant[data-message-id]:not(.is-live)') ? body : null
}

function activeReplyRange(): { range: Range; body: Element; messageId: string } | undefined {
  const selection = document.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return
  const range = selection.getRangeAt(0)
  const body = replyTextAt(range.startContainer)
  if (!body || replyTextAt(range.endContainer) !== body || body.closest('[inert], [hidden]')) return
  const messageId = body.closest<HTMLElement>('[data-message-id]')?.dataset.messageId
  if (!messageId) return
  return { range, body, messageId }
}

function boxOfRange(range: Range, body: Element): SelectionBox {
  const rect = range.getBoundingClientRect()
  const rects = range.getClientRects()
  let firstRect = rect
  let lastRect = rect
  for (let i = 0; i < rects.length; i++) {
    const item = rects[i]!
    if (item.width > 0 || item.height > 0) {
      firstRect = item
      break
    }
  }
  for (let i = rects.length - 1; i >= 0; i--) {
    const item = rects[i]!
    if (item.width > 0 || item.height > 0) {
      lastRect = item
      break
    }
  }
  const scroller = body.closest('.transcript')
  return { rect, firstRect, lastRect, scrollerRect: scroller ? scroller.getBoundingClientRect() : null }
}

function offsetInBody(body: Element, range: Range): number {
  const before = range.cloneRange()
  before.selectNodeContents(body)
  before.setEnd(range.startContainer, range.startOffset)
  return before.toString().length
}

/** Lightweight geometry read used on scroll/resize without serializing prefix text. */
export function selectionBoxAtReply(): SelectionBox | undefined {
  const active = activeReplyRange()
  return active ? boxOfRange(active.range, active.body) : undefined
}

/** Fast check avoiding prefix serialization when messageId or selected text already differs. */
export function matchesReplySelection(passage: ReplyQuote | undefined): boolean {
  if (!passage) return false
  const active = activeReplyRange()
  if (!active || active.messageId !== passage.messageId) return false
  if (active.range.toString() !== passage.text) return false
  return offsetInBody(active.body, active.range) === passage.offset
}

export function quoteAtSelection(sessionId: string): { quote: ReplyQuote; box: SelectionBox } | undefined {
  const active = activeReplyRange()
  if (!active) return
  const text = active.range.toString()
  if (!text.trim() || text.length > 4000) return
  return {
    quote: { sessionId, messageId: active.messageId, offset: offsetInBody(active.body, active.range), text },
    box: boxOfRange(active.range, active.body),
  }
}

const hasBracket = new RegExp('[' + emphasisBrackets + ']', 'u')

function changedEmphasisBoundary(node: Element): boolean {
  if (node.tagName !== 'STRONG' && node.tagName !== 'EM') return false
  const text = node.textContent
  if (!text) return false
  return (
    (emphasisBrackets.includes(text.charAt(0)) && /[^\s\p{P}\p{S}]$/u.test(node.previousSibling?.nodeValue ?? ''))
    || (emphasisBrackets.includes(text.charAt(text.length - 1)) && /^[^\s\p{P}\p{S}]/u.test(node.nextSibling?.nodeValue ?? ''))
  )
}

function rangeFromTextOffsets(content: Element, start: number, end: number, checkEmphasis = false): Range | undefined {
  const mask = checkEmphasis ? NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT : NodeFilter.SHOW_TEXT
  const nodes = document.createTreeWalker(content, mask)
  const range = document.createRange()
  let index = 0
  let started = false
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    // Adjacent spans may have paired differently before bracket support. The old offset alone cannot disambiguate them.
    if (node instanceof Element) {
      if (!started && changedEmphasisBoundary(node)) return undefined
      continue
    }
    const length = node.textContent?.length ?? 0
    const next = index + length
    if (!started && start < next) {
      range.setStart(node, start - index)
      started = true
    }
    if (started && end <= next) {
      range.setEnd(node, end - index)
      return range
    }
    index = next
  }
  return undefined
}

interface NormalizedRun {
  normStart: number
  normEnd: number
  node: Text
  nodeOffset: number
}

function locateNormalizedUnique(content: Element, quoteText: string): Range | undefined {
  const target = quoteText.replace(/\s+/gu, ' ').trim()
  if (!target) return undefined
  const nodes = document.createTreeWalker(content, NodeFilter.SHOW_TEXT)
  const runs: NormalizedRun[] = []
  let norm = ''
  let lastBlock: Element | null = null
  for (let raw = nodes.nextNode(); raw; raw = nodes.nextNode()) {
    const node = raw as Text
    const parent = node.parentElement
    if (!parent || parent.closest(NON_CONTENT_SELECTOR)) continue
    const value = node.data
    if (!value) continue
    const block = parent.closest(BLOCK_BOUNDARY_SELECTOR)
    if (lastBlock && block !== lastBlock && norm.length > 0 && !norm.endsWith(' ')) norm += ' '
    lastBlock = block
    let i = 0
    while (i < value.length) {
      if (/\s/u.test(value[i]!)) {
        const wsStart = i
        while (i < value.length && /\s/u.test(value[i]!)) i++
        if (norm.length > 0 && !norm.endsWith(' ')) {
          const normStart = norm.length
          norm += ' '
          runs.push({ normStart, normEnd: normStart + 1, node, nodeOffset: wsStart })
        }
      } else {
        const runStart = i
        while (i < value.length && !/\s/u.test(value[i]!)) i++
        const slice = value.slice(runStart, i)
        const normStart = norm.length
        norm += slice
        runs.push({ normStart, normEnd: normStart + slice.length, node, nodeOffset: runStart })
      }
    }
  }
  const at = norm.indexOf(target)
  if (at < 0 || norm.indexOf(target, at + 1) >= 0) return undefined
  const endPos = at + target.length
  let startPoint: { node: Text; offset: number } | undefined
  let endPoint: { node: Text; offset: number } | undefined
  for (const run of runs) {
    if (!startPoint && at < run.normEnd) {
      const delta = Math.max(0, at - run.normStart)
      startPoint = { node: run.node, offset: run.nodeOffset + delta }
    }
    if (startPoint && endPos <= run.normEnd) {
      const delta = Math.max(0, endPos - run.normStart)
      endPoint = { node: run.node, offset: run.nodeOffset + delta }
      break
    }
  }
  if (!startPoint || !endPoint) return undefined
  const range = document.createRange()
  range.setStart(startPoint.node, startPoint.offset)
  range.setEnd(endPoint.node, endPoint.offset)
  return range
}

/**
 * Locates the quoted passage inside a rendered assistant message without marking changed or ambiguous text.
 * Tries exact offset, unique exact match, and unique whitespace-normalized match across block boundaries.
 */
export function locateQuoteRange(content: Element, quote: Pick<ReplyQuote, 'offset' | 'text'>): Range | undefined {
  const text = content.textContent
  if (!text || !quote.text) return undefined
  if (text.slice(quote.offset, quote.offset + quote.text.length) === quote.text) {
    const checkEmphasis = text.indexOf(quote.text) < quote.offset && hasBracket.test(text)
    return rangeFromTextOffsets(content, quote.offset, quote.offset + quote.text.length, checkEmphasis)
  }
  const exact = text.indexOf(quote.text)
  if (exact >= 0) {
    if (text.indexOf(quote.text, exact + 1) >= 0) return undefined
    return rangeFromTextOffsets(content, exact, exact + quote.text.length)
  }
  return locateNormalizedUnique(content, quote.text)
}

let activeRevealFrame = 0
let activeHighlightTimer = 0
let activeRevealToken = 0

/** Cancels any pending quote reveal and removes the transient passage highlight. */
export function clearQuoteHighlight(): void {
  activeRevealToken++
  if (activeRevealFrame) {
    cancelAnimationFrame(activeRevealFrame)
    activeRevealFrame = 0
  }
  if (activeHighlightTimer) {
    clearTimeout(activeHighlightTimer)
    activeHighlightTimer = 0
  }
  if (typeof CSS !== 'undefined' && 'highlights' in CSS) CSS.highlights.delete(HIGHLIGHT_NAME)
}

/**
 * Reveals the quoted passage in the current transcript via `useReadingPosition`, selects it,
 * and paints a transient CSS Custom Highlight. A changed source is never marked as the original words.
 */
export function revealQuote(
  quote: ReplyQuote,
  reveal: (messageId: string, offset?: number, hold?: boolean) => void,
  container?: HTMLElement | null,
): void {
  clearQuoteHighlight()
  const token = activeRevealToken
  reveal(quote.messageId, undefined, true)
  const selector = `.message-assistant[data-message-id="${CSS.escape(quote.messageId)}"]`
  let attempts = 0
  const locate = () => {
    activeRevealFrame = 0
    if (token !== activeRevealToken) return
    const root = container?.isConnected ? container : document
    const row = root.querySelector<HTMLElement>(root === document ? `.transcript ${selector}` : selector)
    const content = row?.querySelector('.message-text')
    if (!row || !content || row.getClientRects().length === 0) {
      if (++attempts < REVEAL_MAX_FRAMES) activeRevealFrame = requestAnimationFrame(locate)
      return
    }
    const range = locateQuoteRange(content, quote)
    if (!range) return
    const pane = (container?.isConnected ? container : row.closest<HTMLElement>('.transcript')) ?? null
    if (pane) {
      const paneRect = pane.getBoundingClientRect()
      const rowRect = row.getBoundingClientRect()
      const rangeRect = range.getBoundingClientRect()
      if (
        paneRect.height > 0
        && (rangeRect.height === 0 || rangeRect.top < paneRect.top + REVEAL_MARGIN || rangeRect.bottom > paneRect.bottom - REVEAL_MARGIN)
      ) {
        const targetBand = Math.max(
          REVEAL_MARGIN,
          Math.min(paneRect.height * 0.35, paneRect.height - Math.min(rangeRect.height, paneRect.height * 0.5) - REVEAL_MARGIN),
        )
        const offset = targetBand - (rangeRect.top - rowRect.top)
        reveal(quote.messageId, offset, true)
      }
    }
    const selection = document.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    if (typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined') {
      CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(range))
      activeHighlightTimer = window.setTimeout(() => {
        activeHighlightTimer = 0
        CSS.highlights.delete(HIGHLIGHT_NAME)
      }, HIGHLIGHT_DURATION_MS)
    }
  }
  activeRevealFrame = requestAnimationFrame(locate)
}
