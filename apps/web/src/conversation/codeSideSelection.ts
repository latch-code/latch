import { SIDE_QUESTION_EXCERPT_CHARS } from '@latch-code/protocol'

function sourceExcerpt(text: string, start: number, end: number) {
  const excerpt = text.slice(start, end)
  if (!excerpt.trim() || excerpt.length > SIDE_QUESTION_EXCERPT_CHARS) return undefined
  return { start, end, text: excerpt }
}

export function textExcerpt(raw: string, shown: string, selection: string, shownStart: number) {
  const shownEnd = shownStart + selection.length
  if (!selection || shownStart < 0 || shown.slice(shownStart, shownEnd) !== selection) return undefined
  if (raw === shown) return sourceExcerpt(raw, shownStart, shownEnd)

  // Styling can remove markup. The first and last possible alignments must agree on a contiguous source range.
  let left = -1,
    first = -1
  for (let index = 0; index < shownEnd; index++) {
    left = raw.indexOf(shown[index]!, left + 1)
    if (left < 0) return undefined
    if (index === shownStart) first = left
  }
  let right = raw.length,
    last = -1
  for (let index = shown.length - 1; index >= shownStart; index--) {
    if (right === 0) return undefined
    right = raw.lastIndexOf(shown[index]!, right - 1)
    if (right < 0) return undefined
    if (index === shownEnd - 1) last = right
  }
  return first === right && left === last && last - first + 1 === selection.length ? sourceExcerpt(raw, first, last + 1) : undefined
}

export function textRange(raw: string, source: HTMLElement, range: Range) {
  if (!source.contains(range.startContainer) || !source.contains(range.endContainer)) return undefined
  const shown = source.textContent ?? ''
  const prefix = range.cloneRange()
  prefix.setStart(source, 0)
  prefix.setEnd(range.startContainer, range.startOffset)
  return textExcerpt(raw, shown, range.toString(), prefix.toString().length)
}

/** A range of diff lines and character offsets in the Host's canonical text. */
export function lineExcerpt(lines: readonly string[], first: number, last: number, firstOffset = 0, lastOffset = lines[last]?.length ?? 0) {
  const lastLine = lines[last]
  if (first < 0 || last < first || lastLine === undefined) return undefined
  const start = first === 0 ? 0 : lines.slice(0, first).join('\n').length + 1
  const end = start + lines.slice(first, last + 1).join('\n').length - (lastLine.length - lastOffset)
  return sourceExcerpt(lines.join('\n'), start + firstOffset, end)
}

export function selectedDiffRows(source: HTMLElement, range: Range | undefined) {
  const lines = Array.from(source.querySelectorAll<HTMLElement>('[data-code-side-line]'))
  if (!range) return []
  if (!source.contains(range.startContainer) || !source.contains(range.endContainer)) return []
  return lines.filter(line => range.intersectsNode(line))
}

function rowOffset(line: HTMLElement, raw: string, range: Range | undefined, edge: 'start' | 'end') {
  const full = edge === 'start' ? 0 : raw.length
  const node = edge === 'start' ? range?.startContainer : range?.endContainer
  if (!range || !node || !line.contains(node) || !raw) return full
  const accessible = line.querySelector('.sr-only')?.textContent?.length ?? 0
  const sum = range.cloneRange()
  sum.setStart(line, 0)
  sum.setEnd(node, edge === 'start' ? range.startOffset : range.endOffset)
  const offset = Math.max(0, sum.toString().length - accessible)
  const shown = line.textContent?.slice(accessible) ?? ''
  if (offset === 0) return 0
  if (offset === shown.length) return raw.length
  const displayed = raw.endsWith('\r') ? raw.slice(0, -1) : raw
  return shown === displayed ? offset : undefined
}

export function diffRangeExcerpt(lines: readonly string[], first: number, rows: readonly HTMLElement[], range: Range | undefined) {
  const last = first + rows.length - 1
  const firstRow = rows[0],
    lastRow = rows.at(-1)
  if (!firstRow || !lastRow || lines[first] === undefined || lines[last] === undefined) return undefined
  const from = rowOffset(firstRow, lines[first], range, 'start')
  const to = rowOffset(lastRow, lines[last], range, 'end')
  if (from === undefined || to === undefined) return undefined
  return lineExcerpt(lines, first, last, from, to)
}
