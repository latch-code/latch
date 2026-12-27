import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Search } from 'lucide-react'
import { CloseGlyph, IconButton } from '@latch-code/ui'
import { defineCopy, formatNumber } from '../../core/i18n.ts'
import type { ShellBrowser } from '../../core/shell.ts'

const COPY = defineCopy(
  {
    find: '在网页中查找',
    previous: '上一个匹配项',
    next: '下一个匹配项',
    close: '关闭网页查找',
    none: '无匹配',
    failed: '查找失败，请重试',
  },
  {
    find: 'Find on page',
    previous: 'Previous match',
    next: 'Next match',
    close: 'Close page search',
    none: 'No matches',
    failed: 'Couldn’t search. Try again.',
  },
)

export function PageFind({
  shell,
  tabId,
  focusRequest,
  onClose,
}: {
  shell: ShellBrowser
  tabId: string
  focusRequest: number
  onClose(): void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<{ count: number; active: number } | 'error'>()
  const composing = useRef(false)
  const seq = useRef(0)
  useLayoutEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [focusRequest])
  useEffect(() => {
    const stop = shell.subscribe(event => {
      if (event.type === 'matches' && event.tabId === tabId) setResult(event)
    })
    return () => {
      stop()
      void shell.find?.(tabId, '')
    }
  }, [shell, tabId])
  const search = (text: string, direction: 'start' | 'previous' | 'next' = 'start') => {
    const current = ++seq.current
    if (direction === 'start') setResult(undefined)
    void shell
      .find?.(tabId, text, direction)
      .then(answer => {
        if (current === seq.current && !answer.ok) setResult('error')
      })
      .catch(() => {
        if (current === seq.current) setResult('error')
      })
  }
  const close = () => {
    onClose()
    void shell.focus(tabId)
  }
  return (
    <div
      className="browser-find"
      role="search"
      aria-label={COPY.find}
      onKeyDown={event => {
        if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'Escape' || (event.key === 'Enter' && event.target === input.current)) {
          event.stopPropagation()
          event.preventDefault()
          if (event.key === 'Escape') close()
          else if (query) search(query, event.shiftKey ? 'previous' : 'next')
        }
      }}>
      <Search size={14} aria-hidden="true" />
      <input
        ref={input}
        aria-label={COPY.find}
        value={query}
        placeholder={COPY.find}
        maxLength={256}
        spellCheck={false}
        autoComplete="off"
        onCompositionStart={() => {
          composing.current = true
        }}
        onCompositionEnd={event => {
          composing.current = false
          search(event.currentTarget.value)
        }}
        onChange={event => {
          setQuery(event.target.value)
          if (!composing.current) search(event.target.value)
        }}
      />
      <span role="status">
        {query && result
          ? result === 'error'
            ? COPY.failed
            : result.count
              ? formatNumber(result.active) + ' / ' + formatNumber(result.count)
              : COPY.none
          : null}
      </span>
      <IconButton icon={ChevronUp} size="xs" label={COPY.previous} disabled={!query} onClick={() => search(query, 'previous')} />
      <IconButton icon={ChevronDown} size="xs" label={COPY.next} disabled={!query} onClick={() => search(query, 'next')} />
      <IconButton icon={CloseGlyph} size="xs" label={COPY.close} onClick={close} />
    </div>
  )
}
