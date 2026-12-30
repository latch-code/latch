import { useEffect, useRef, useState, type RefObject } from 'react'

import { IconButton, SearchField, ChevronDownGlyph, ChevronUpGlyph, CloseGlyph, ValuePicker } from '@latch-code/ui'
import type { Message } from '@latch-code/protocol'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { textMatches } from '../textSearch.ts'
import { overlayDismissed } from '../escapeGrace.ts'
import {
  carriedIndex,
  elementRanges,
  findClearance,
  lazyOutputMatches,
  matchPlacement,
  outputRange,
  withMatchKeys,
} from './transcriptFind.ts'

const CLEARANCE = 'margin-block-start'
const clearanceOn = (content: HTMLElement) => Number.parseFloat(content.style.getPropertyValue(CLEARANCE)) || 0
const TOOL_OUTPUT = '.tool-output'
// Finding in a long conversation mounts the entire history. Never rescan it on every token.
const LIVE_RESCAN_MS = 200

const COPY = defineCopy(
  {
    region: '会话内查找',
    label: '查找消息内容',
    placeholder: '在会话中查找',
    source: '消息来源',
    all: '全部',
    user: '输入',
    assistant: '回复',
    tool: '工具',
    system: '系统',
    toolMessages: '工具消息',
    previousMatch: '上一个匹配',
    previous: '上一个',
    nextMatch: '下一个匹配',
    next: '下一个',
    closeFind: '关闭查找',
    close: '关闭',
  },
  {
    region: 'Find in session',
    label: 'Find in messages',
    placeholder: 'Find in session',
    source: 'Message source',
    all: 'All',
    user: 'Input',
    assistant: 'Reply',
    tool: 'Tools',
    system: 'System',
    toolMessages: 'Tool messages',
    previousMatch: 'Previous match',
    previous: 'Previous',
    nextMatch: 'Next match',
    next: 'Next',
    closeFind: 'Close find',
    close: 'Close',
  },
)

const SOURCES = ['all', 'user', 'assistant', 'tool', 'system'] as const
type Source = (typeof SOURCES)[number]

interface Scanned {
  range?: Range
  messageId: string
  outputIndex?: number
  row: HTMLElement
}
type Found = Scanned & { key: string }

/** Bring a match into a code preview without expanding a long block or taking focus from Find.
 * Restore only scroll offsets that still belong to the search when the reader leaves the match. */
function revealCodeMatch(range: Range): (() => void) | undefined {
  const pre = range.startContainer.parentElement?.closest<HTMLPreElement>('.message-code pre')
  if (!pre) return undefined
  const rect = range.getBoundingClientRect()
  const box = pre.getBoundingClientRect()
  const x = box.left + pre.clientLeft
  const y = box.top + pre.clientTop
  const width = pre.clientWidth
  const height = pre.clientHeight
  if (!rect.height || !width || !height) return undefined
  const top = pre.scrollTop
  const left = pre.scrollLeft
  if (rect.top < y || rect.bottom > y + height) {
    const line = Number.parseFloat(getComputedStyle(pre).lineHeight) || rect.height
    pre.scrollTop = Math.round((top + rect.top - y - (height - rect.height) / 2) / line) * line
  }
  if (rect.left < x || rect.right > x + width) pre.scrollLeft = left + rect.left - x - Math.max(0, (width - rect.width) / 2)
  const movedTop = pre.scrollTop
  const movedLeft = pre.scrollLeft
  if (movedTop === top && movedLeft === left) return undefined
  return () => {
    if (!pre.isConnected) return
    if (movedTop !== top && pre.scrollTop === movedTop) pre.scrollTop = top
    if (movedLeft !== left && pre.scrollLeft === movedLeft) pre.scrollLeft = left
  }
}

/** Floats over the conversation, which keeps its width. */
export function FindBar({
  sessionId,
  revision,
  liveId,
  messages,
  complete = true,
  focusRequest = 0,
  fallbackFocus,
  onReveal,
  onQueryActive,
  onClose,
}: {
  sessionId: string
  revision: number
  /** The assistant row in the transcript before its message joins the committed history. */
  liveId?: string | undefined
  messages: readonly Message[]
  /** False while older history is still being read: the count can still grow. */
  complete?: boolean
  /** A new value takes focus back to the field, with what it holds selected. */
  focusRequest?: number
  /** Where focus goes on closing when what had it is gone, as a palette that opened this is. */
  fallbackFocus?: RefObject<{ focus(options?: FocusOptions): void } | null>
  onReveal: (id: string, offset?: number) => void
  onQueryActive: (active: boolean) => void
  onClose: () => void
}) {
  const locale = useLocale()
  const [query, setQuery] = useState(''),
    [source, setSource] = useState<Source>('all'),
    [found, setFound] = useState<Found[]>([]),
    [index, setIndex] = useState(0),
    [materialized, setMaterialized] = useState<Array<{ key: string; range: Range }>>([]),
    [textVersion, setTextVersion] = useState(0),
    [outputVersion, setOutputVersion] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const previous = useRef(document.activeElement instanceof HTMLElement ? document.activeElement : null)
  // A rescan of the same search (code was coloured, a running turn added text) finds the same matches: the reader stays
  // where they are. Only a match that has not been shown yet moves the view, so a rescan landing before the frame that
  // shows it does not lose the step.
  const shownMatch = useRef<{ key: string; positioned: boolean } | null>(null)
  const restoreCode = useRef<(() => void) | undefined>(undefined)
  const scanned = useRef({ query: '', sessionId, source })
  useEffect(() => {
    const fallback = fallbackFocus?.current
    return () => {
      restoreCode.current?.()
      document.querySelector<HTMLElement>('.transcript-content')?.style.removeProperty(CLEARANCE)
      const back = previous.current?.isConnected ? previous.current : fallback
      back?.focus({ preventScroll: true })
    }
  }, [])
  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [focusRequest])
  useEffect(() => {
    const root = document.querySelector('.transcript-content')
    const same = scanned.current.query === query && scanned.current.sessionId === sessionId && scanned.current.source === source
    // A phone picker is a modal. Wait until it has closed before returning focus to the query.
    if (scanned.current.source !== source) input.current?.focus({ preventScroll: true })
    scanned.current = { query, sessionId, source }
    if (!same) shownMatch.current = null
    if (!root || !query) {
      setFound([])
      setIndex(0)
      setMaterialized([])
      return
    }
    // Scope before applying the result limit so a long command cannot crowd out a later reply.
    const ids = source === 'all' ? undefined : new Set(messages.filter(message => message.role === source).map(message => message.id))
    if (source === 'assistant' && liveId) ids?.add(liveId)
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT),
      matches: Scanned[] = [],
      codes = new Set<Element>()
    for (let node = walker.nextNode(); node && matches.length < 500; node = walker.nextNode()) {
      const element = node.parentElement,
        row = element?.closest<HTMLElement>('[data-message-id]')
      // A submitted question is still part of the user's message even when it links to the original form.
      if (
        !row
        || element?.closest(`button:not(.user-question-reply .user-reply-quote), input, textarea, [aria-hidden="true"], ${TOOL_OUTPUT}`)
      )
        continue
      if (ids && !ids.has(row.dataset.messageId!)) continue
      // Code and a command line are searched as one text: colouring splits their text into tokens, which must not change
      // what matches.
      const code = element?.closest('.message-code code, .command-line')
      if (code) {
        if (!codes.has(code)) {
          codes.add(code)
          for (const range of elementRanges(code, query, 500 - matches.length))
            matches.push({ range, messageId: row.dataset.messageId!, row })
        }
        continue
      }
      for (const match of textMatches(node.textContent ?? '', query, 500 - matches.length)) {
        const range = document.createRange()
        range.setStart(node, match.start)
        range.setEnd(node, match.end)
        matches.push({ range, messageId: row.dataset.messageId!, row })
      }
    }
    for (const match of source === 'all' || source === 'tool' ? lazyOutputMatches(messages, query) : []) {
      const row = root.querySelector<HTMLElement>('.tool-card[data-message-id="' + CSS.escape(match.messageId) + '"]')
      if (row && !row.classList.contains('has-approval')) matches.push({ ...match, row })
    }
    matches.sort((left, right) => {
      if (left.row === right.row) return Number(left.outputIndex !== undefined) - Number(right.outputIndex !== undefined)
      return left.row.compareDocumentPosition(right.row) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    })
    const keyed = withMatchKeys(matches.slice(0, 500))
    setFound(keyed)
    if (same) setIndex(carriedIndex(found[index]?.key, keyed, index))
    else {
      setIndex(0)
      setMaterialized([])
    }
  }, [query, source, sessionId, revision, liveId, messages, textVersion, locale])
  useEffect(() => {
    const root = document.querySelector('.transcript-content')
    if (!root || !query) return
    // A lazy output can mount after the reveal frame. Syntax colouring can replace text nodes after either kind of
    // range was built. Output matches already have stable keys, so those changes only need to refresh their ranges.
    let frame = 0
    let pendingText: ReturnType<typeof setTimeout> | undefined
    const trackReply = liveId && (source === 'all' || source === 'assistant')
    let codeChanged = false
    let outputChanged = false
    const element = (node: Node) => (node instanceof Element ? node : node.parentElement)
    const inCode = ({ target }: MutationRecord) => element(target)?.closest('.message-code code')
    const touchesOutput = ({ target, addedNodes, removedNodes }: MutationRecord) =>
      element(target)?.closest(TOOL_OUTPUT)
      || [...addedNodes, ...removedNodes].some(
        node => node instanceof Element && (node.matches(TOOL_OUTPUT) || node.querySelector(TOOL_OUTPUT)),
      )
    const inReply = ({ target }: MutationRecord) => element(target)?.closest<HTMLElement>('[data-message-id]')?.dataset.messageId === liveId
    const rescan = () => {
      pendingText = undefined
      if (scanned.current.sessionId === sessionId) setTextVersion(value => value + 1)
    }
    const observer = new MutationObserver(changes => {
      codeChanged ||= changes.some(inCode)
      outputChanged ||= changes.some(touchesOutput)
      // Body-only frames reach the transcript without publishing the root's revision.
      // Observe what was actually drawn, including a deferred Markdown update. A steady
      // stream must never postpone the scan until the reply ends.
      if (trackReply && !codeChanged && pendingText === undefined && changes.some(inReply)) pendingText = setTimeout(rescan, LIVE_RESCAN_MS)
      if (frame || (!codeChanged && !outputChanged)) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (codeChanged) {
          clearTimeout(pendingText)
          rescan()
        }
        if (outputChanged) setOutputVersion(value => value + 1)
        codeChanged = false
        outputChanged = false
      })
    })
    observer.observe(root, { childList: true, characterData: true, subtree: true })
    return () => {
      observer.disconnect()
      clearTimeout(pendingText)
      cancelAnimationFrame(frame)
    }
  }, [query, sessionId, source, liveId])
  useEffect(() => {
    if ('highlights' in CSS && typeof Highlight !== 'undefined') {
      const ranges = [...found.flatMap(item => (item.range ? [item.range] : [])), ...materialized.map(item => item.range)]
      const target = found[index]
      const current = target?.range ?? materialized.find(item => item.key === target?.key)?.range
      CSS.highlights.set('latch-find', new Highlight(...ranges))
      CSS.highlights.set('latch-find-current', new Highlight(...(current ? [current] : [])))
      return () => {
        CSS.highlights.delete('latch-find')
        CSS.highlights.delete('latch-find-current')
      }
    }
    return undefined
  }, [found, index, materialized])
  useEffect(() => {
    const target = found[index]
    if (!target) {
      restoreCode.current?.()
      restoreCode.current = undefined
      document.querySelector<HTMLElement>('.transcript-content')?.style.removeProperty(CLEARANCE)
      return
    }
    if (shownMatch.current?.key !== target.key) {
      const inner =
        target.outputIndex === undefined
          ? target.range?.startContainer.parentElement
          : target.row.querySelector('.tool-tray > .ui-collapse > .ui-collapse-inner')
      const question = inner?.closest<HTMLDetailsElement>('details.question-result')
      if (question) question.open = true
      for (
        let hidden = (inner ?? target.row).closest('[hidden="until-found"]');
        hidden;
        hidden = hidden.parentElement?.closest('[hidden="until-found"]') ?? null
      )
        hidden.dispatchEvent(new Event('beforematch'))
    }
    const frame = requestAnimationFrame(() => {
      const shown = found.flatMap(match => {
        if (match.outputIndex === undefined) return []
        const output = match.row.querySelector(TOOL_OUTPUT),
          range = output ? outputRange(output, query, match.outputIndex) : undefined
        return range ? [{ key: match.key, range }] : []
      })
      setMaterialized(shown)
      const range = target.range ?? shown.find(item => item.key === target.key)?.range
      const previous = shownMatch.current
      if (previous?.key === target.key && (previous.positioned || !range)) return
      shownMatch.current = { key: target.key, positioned: range !== undefined }
      restoreCode.current?.()
      restoreCode.current = range ? revealCodeMatch(range) : undefined
      const pane = target.row.closest('.transcript')
      if (!range || !pane) {
        onReveal(target.messageId)
        return
      }
      const content = target.row.closest<HTMLElement>('.transcript-content')
      const rect = range.getBoundingClientRect()
      if (content && bar.current) {
        // A match can end just before the floating bar while the rest of the same prompt sits behind it.
        const bubble = range.startContainer.parentElement?.closest('.user-bubble')?.getBoundingClientRect()
        const clearance = findClearance(
          bubble ? { top: rect.top, height: rect.height, left: bubble.left, right: bubble.right } : rect,
          bar.current.getBoundingClientRect(),
          { top: pane.getBoundingClientRect().top, scrollTop: pane.scrollTop },
          clearanceOn(content),
        )
        if (clearance) content.style.setProperty(CLEARANCE, `${String(clearance)}px`)
        else content.style.removeProperty(CLEARANCE)
      }
      // Clearance may have moved the range since it was measured.
      const place = matchPlacement(range.getBoundingClientRect(), target.row.getBoundingClientRect(), pane.getBoundingClientRect())
      if (place.move) onReveal(target.messageId, place.offset)
    })
    return () => cancelAnimationFrame(frame)
  }, [found, index, onReveal, query, outputVersion])
  const next = (step: number) => {
    setIndex(value => (found.length ? (value + step + found.length) % found.length : 0))
  }
  return (
    <div
      ref={bar}
      className="find-bar"
      role="search"
      data-frosted=""
      aria-label={COPY.region}
      onKeyDownCapture={event => {
        // The picker owns Enter and Escape while its menu or phone sheet has focus.
        if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target) || event.target.closest('[popover], dialog'))
          return
        // These keys belong to the input method while it composes: Enter commits the text, Esc drops it.
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
          if (event.key === 'Escape') event.preventDefault()
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          overlayDismissed()
          onClose()
        }
        if (event.key === 'Enter' && event.target === input.current) {
          event.preventDefault()
          next(event.shiftKey ? -1 : 1)
        }
      }}>
      <SearchField
        ref={input}
        variant="ghost"
        label={COPY.label}
        placeholder={COPY.placeholder}
        value={query}
        onValueChange={value => {
          setQuery(value)
          if (!!value !== !!query) onQueryActive(!!value)
        }}
      />
      <ValuePicker<Source>
        label={COPY.source}
        value={source}
        valueText={COPY[source]}
        size="xs"
        menuChevron
        width="xs"
        options={SOURCES.map(value => ({ value, label: value === 'tool' ? COPY.toolMessages : COPY[value] }))}
        onValueChange={setSource}
      />
      <span role="status">
        {query ? `${found.length ? `${index + 1}/${found.length}${found.length === 500 ? '+' : ''}` : '0/0'}${complete ? '' : '…'}` : ''}
      </span>
      <IconButton
        label={COPY.previousMatch}
        tooltip={COPY.previous}
        shortcut="⇧⏎"
        size="xs"
        icon={ChevronUpGlyph}
        disabled={!found.length}
        onClick={() => {
          next(-1)
        }}
      />
      <IconButton
        label={COPY.nextMatch}
        tooltip={COPY.next}
        shortcut="⏎"
        size="xs"
        icon={ChevronDownGlyph}
        disabled={!found.length}
        onClick={() => {
          next(1)
        }}
      />
      <IconButton label={COPY.closeFind} tooltip={COPY.close} shortcut="esc" size="xs" icon={CloseGlyph} onClick={onClose} />
    </div>
  )
}
