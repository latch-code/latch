import type { Terminal } from '@xterm/xterm'

export interface TerminalMatch {
  row: number
  current: number
  total: number
}

interface CachedTerminalHits {
  needle: string
  length: number
  baseY: number
  cursorY: number
  cursorX: number
  firstLine: string
  cursorLine: string
  hits: Array<{ start: number; end: number }>
}

/**
 * Per-terminal WeakMap cache so:
 * 1. Disposed xterm instances and their scrollback arrays are garbage-collected immediately on tab close.
 * 2. Switching between multiple open tabs keeps each tab's search cache warm without thrashing a single global slot.
 * 3. Ring-buffer wraparound at max scrollback (`5000` lines, where `length` and `baseY` stay constant) invalidates in O(1)
 *    by sampling the head line and active cursor line.
 */
const hitCache = new WeakMap<Terminal, CachedTerminalHits>()

function collectHits(terminal: Terminal, needle: string): Array<{ start: number; end: number }> {
  const buffer = terminal.buffer.active
  const firstLine = buffer.getLine(0)?.translateToString(true) ?? ''
  const cursorLine = buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) ?? ''
  const cached = hitCache.get(terminal)
  if (
    cached
    && cached.needle === needle
    && cached.length === buffer.length
    && cached.baseY === buffer.baseY
    && cached.cursorY === buffer.cursorY
    && cached.cursorX === buffer.cursorX
    && cached.firstLine === firstLine
    && cached.cursorLine === cursorLine
  ) {
    return cached.hits
  }
  const hits: Array<{ start: number; end: number }> = []
  for (let row = 0; row < buffer.length; row++) {
    const start = row
    let line = buffer.getLine(row)?.translateToString(!buffer.getLine(row + 1)?.isWrapped) ?? ''
    while (buffer.getLine(row + 1)?.isWrapped) {
      row++
      line += buffer.getLine(row)?.translateToString(!buffer.getLine(row + 1)?.isWrapped) ?? ''
    }
    if (line.length >= needle.length && line.toLowerCase().includes(needle)) hits.push({ start, end: row })
  }
  hitCache.set(terminal, {
    needle,
    length: buffer.length,
    baseY: buffer.baseY,
    cursorY: buffer.cursorY,
    cursorX: buffer.cursorX,
    firstLine,
    cursorLine,
    hits,
  })
  return hits
}

/** Match logical output lines, including ones soft-wrapped by xterm. Row selection also works for wide and combining characters. */
export function findTerminalLine(terminal: Terminal, query: string, previous: number | undefined, direction: 1 | -1): TerminalMatch {
  const needle = query.toLowerCase()
  if (!needle) {
    terminal.clearSelection()
    return { row: -1, current: 0, total: 0 }
  }
  const hits = collectHits(terminal, needle)
  if (!hits.length) {
    terminal.clearSelection()
    return { row: -1, current: 0, total: 0 }
  }
  let index = hits.length - 1
  if (previous !== undefined) {
    index = direction === 1 ? hits.findIndex(hit => hit.start > previous) : hits.findLastIndex(hit => hit.start < previous)
    if (index < 0) index = direction === 1 ? 0 : hits.length - 1
  }
  const match = hits[index]!
  terminal.selectLines(match.start, match.end)
  terminal.scrollToLine(Math.max(0, match.start - Math.floor(terminal.rows / 2)))
  return { row: match.start, current: index + 1, total: hits.length }
}
