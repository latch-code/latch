import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { Button, IconButton, SearchField, TextField, useCopy, CloseGlyph } from '@latch-code/ui'

import { SyntaxLine, useHighlightedTokens } from './HighlightedCode.tsx'
import { languageForPath } from './highlight-protocol.ts'
import { useViewerMenu } from './viewerActions.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    find: '查找',
    wrap: '自动换行',
    copyFile: '复制文件内容',
    copyPart: '复制本段内容',
    findInPart: '在本段查找',
    findInFile: '查找文件内容',
    next: '下一个',
    goToLine: '跳到行',
    closeFind: '关闭查找',
    previousLines: '前 200 行',
    linesSuffix: ' 行',
    nextLines: '后 200 行',
    copied: '已复制',
    copyUnavailable: '复制不可用，请手动选择内容',
  },
  {
    find: 'Find',
    wrap: 'Wrap lines',
    copyFile: 'Copy file content',
    copyPart: 'Copy this part',
    findInPart: 'Find in this part',
    findInFile: 'Find in file',
    next: 'Next',
    goToLine: 'Go to line',
    closeFind: 'Close find',
    previousLines: 'Previous 200 lines',
    linesSuffix: ' lines',
    nextLines: 'Next 200 lines',
    copied: 'Copied',
    copyUnavailable: 'Could not copy. Select the content manually.',
  },
)

export function TextPreview({
  text,
  path,
  line = 1,
  endLine,
  highlightRange = false,
  lineRequest,
  readingLine,
  sensitive = false,
  paged = false,
}: {
  text: string
  path?: string
  line?: number
  endLine?: number
  highlightRange?: boolean
  /** A new value asks for `line` again, so choosing the same line twice comes back to it. */
  lineRequest?: unknown
  readingLine?: RefObject<number | null>
  sensitive?: boolean
  paged?: boolean
}) {
  const lines = useMemo(() => text.split(/\r?\n/u), [text])
  const tokens = useHighlightedTokens(text, languageForPath(path ?? ''), !sensitive)
  const search = useRef<HTMLInputElement>(null)
  const content = useRef<HTMLPreElement>(null)
  const requestedLine = useRef(line)
  const lastRequest = useRef(lineRequest)
  const [start, setStart] = useState(Math.max(0, line - 1)),
    [query, setQuery] = useState(''),
    [wrap, setWrap] = useState(false),
    [findRequest, setFindRequest] = useState(0)
  const copied = useCopy()
  const openFind = () => setFindRequest(request => request + 1)
  // Focus as the menu closes, after the phone sheet returns focus and before further input can choose another control.
  useLayoutEffect(() => {
    if (findRequest) search.current?.focus({ preventScroll: true })
  }, [findRequest])
  useViewerMenu([
    { id: 'find', label: paged ? COPY.findInPart : COPY.find, onSelect: openFind },
    {
      id: 'wrap',
      label: COPY.wrap,
      checked: wrap,
      onSelect: () => {
        setWrap(!wrap)
      },
    },
    {
      id: 'copy-content',
      label: paged ? COPY.copyPart : COPY.copyFile,
      onSelect: () => {
        void copied.copy(text)
      },
    },
  ])
  useEffect(() => {
    const changed = requestedLine.current !== line || lastRequest.current !== lineRequest
    requestedLine.current = line
    lastRequest.current = lineRequest
    setStart(previous => Math.max(0, Math.min(lines.length - 1, changed ? line - 1 : previous)))
  }, [line, lineRequest, lines.length])
  useEffect(() => {
    if (!readingLine || !content.current) return
    const node = content.current
    const remember = () => {
      // Wrapped lines have different heights. Locate the first visible line in the current 200-line window.
      const top = node.getBoundingClientRect().top
      let lo = 0,
        hi = node.children.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (node.children[mid]!.getBoundingClientRect().bottom <= top) lo = mid + 1
        else hi = mid
      }
      if (lo < node.children.length) readingLine.current = start + lo + 1
    }
    remember()
    node.addEventListener('scroll', remember)
    return () => node.removeEventListener('scroll', remember)
  }, [readingLine, start, wrap, text])
  const find = () => {
    if (!query) return
    const index = lines.findIndex((value, index) => index > start && value.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
    const first = index < 0 ? lines.findIndex(value => value.toLocaleLowerCase().includes(query.toLocaleLowerCase())) : index
    if (first >= 0) setStart(first)
  }
  useEffect(() => {
    if (!content.current || !('highlights' in CSS) || typeof Highlight === 'undefined') return
    const ranges: Range[] = []
    if (query)
      for (const code of content.current.querySelectorAll('code')) {
        const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT),
          nodes: Text[] = []
        for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text)
        const text = nodes.map(node => node.data).join('')
        const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu')
        for (const match of text.matchAll(pattern)) {
          if (ranges.length >= 1000) break
          const begin = match.index,
            end = begin + match[0].length
          let offset = 0,
            range: Range | undefined
          for (const node of nodes) {
            if (!range && begin < offset + node.length) {
              range = document.createRange()
              range.setStart(node, begin - offset)
            }
            if (range && end <= offset + node.length) {
              range.setEnd(node, end - offset)
              ranges.push(range)
              break
            }
            offset += node.length
          }
        }
        if (ranges.length >= 1000) break
      }
    const highlight = new Highlight(...ranges)
    CSS.highlights.set('latch-file-find', highlight)
    return () => {
      if (CSS.highlights.get('latch-file-find') === highlight) CSS.highlights.delete('latch-file-find')
    }
  }, [query, start, text, tokens])
  return (
    <div
      className="text-preview"
      onKeyDown={event => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault()
          event.stopPropagation()
          openFind()
        }
      }}>
      {findRequest > 0 && (
        <div className="file-preview-controls file-find">
          <SearchField
            ref={search}
            label={paged ? COPY.findInPart : COPY.findInFile}
            placeholder={paged ? COPY.findInPart : COPY.find}
            value={query}
            onValueChange={value => setQuery(value.slice(0, 512))}
            onKeyDown={event => {
              if (event.key === 'Enter') find()
              if (event.key === 'Escape') {
                event.stopPropagation()
                setQuery('')
                setFindRequest(0)
              }
            }}
          />
          <Button size="xs" variant="ghost" onClick={find}>
            {COPY.next}
          </Button>
          <TextField
            label={<span className="sr-only">{COPY.goToLine}</span>}
            className="file-line-jump"
            aria-label={COPY.goToLine}
            type="number"
            min={1}
            max={lines.length}
            value={start + 1}
            onChange={event => {
              const value = Number(event.target.value)
              if (Number.isInteger(value)) setStart(Math.max(0, Math.min(lines.length - 1, value - 1)))
            }}
          />
          <IconButton
            size="xs"
            label={COPY.closeFind}
            icon={CloseGlyph}
            onClick={() => {
              setQuery('')
              setFindRequest(0)
            }}
          />
        </div>
      )}
      <pre ref={content} className="file-text" data-wrap={wrap ? '' : undefined} tabIndex={0}>
        {lines.slice(start, start + 200).map((text, index) => {
          const lineNumber = start + index + 1
          const inTargetRange = highlightRange && lineNumber >= line && lineNumber <= Math.max(line, endLine ?? line)
          return (
            <span className="file-text-line" data-target-line={inTargetRange ? '' : undefined} key={start + index}>
              <span className="file-line-number" aria-hidden="true">
                {lineNumber}
              </span>
              <code>{text ? <SyntaxLine text={text} tokens={tokens?.[start + index]} /> : ' '}</code>
            </span>
          )
        })}
      </pre>
      {lines.length > 200 && (
        <div className="file-preview-controls file-text-pages">
          <Button size="xs" variant="ghost" disabled={start === 0} onClick={() => setStart(Math.max(0, start - 200))}>
            {COPY.previousLines}
          </Button>
          <span>
            {start + 1}–{Math.min(start + 200, lines.length)} / {lines.length}
            {COPY.linesSuffix}
          </span>
          <Button size="xs" variant="ghost" disabled={start + 200 >= lines.length} onClick={() => setStart(start + 200)}>
            {COPY.nextLines}
          </Button>
        </div>
      )}
      <span className="sr-only" role="status">
        {copied.state === 'copied' ? COPY.copied : copied.state === 'failed' ? COPY.copyUnavailable : ''}
      </span>
    </div>
  )
}
