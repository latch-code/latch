/** A source slice with an identity that survives appending to the last block. */
export interface StreamBlock {
  start: number
  text: string
}

// Line ends the splitter does not read as the parser does.
const LINE_CONTEXT = /[\r﻿]/u
const FENCE = /^ {0,3}(`{3,}|~{3,})/u
const LIST_FENCE = /^(`{3,}|~{3,})/u
const CONTINUATION = /^(?:[ \t]|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$))/u
// Indentation, quote markers and list markers: what may stand before a block's first character on its line.
const CONTAINERS = /^(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$))*/u
// Display math and directives run across blank lines like a fence the splitter does not track.
const OPAQUE_BLOCK = /^(?:\$\$|:::)/u
const HTML = /<[A-Za-z!?/]/u
// A table's delimiter row: its cells split at pipes before code spans pair up.
const TABLE_DELIMITER = /^(?=[^\n]*\|)(?=[^\n]*-)[ \t>|:+*-]+$/mu
// The longest link label is 999 characters.
const LABEL_LIMIT = 1000

/**
 * Whether the `[` at `at`, first on its line, opens a link label ending in `]:`: a link or footnote definition, which
 * gives meaning to references anywhere in the document. Brackets inside a label must be escaped, and a label ends at a
 * blank line.
 */
function definitionAt(source: string, at: number): boolean {
  const limit = Math.min(source.length, at + LABEL_LIMIT + 1)
  for (let index = at + 1; index < limit; index++) {
    const char = source[index]
    if (char === '\\') index++
    else if (char === '[') return false
    else if (char === ']') return source[index + 1] === ':'
    else if (char === '\n' && /^[ \t]*(?:\n|$)/u.test(source.slice(index + 1, index + 1 + 1024))) return false
  }
  // Still open at the label limit: uncertain, so treated as a definition. The end of the source is no definition.
  return limit < source.length
}

/** Where a run of `size` backticks (or dollar signs) starting before `from` closes on this line: the next run of exactly that size. */
function closingRun(line: string, size: number, from: number, mark = '`'): number {
  for (let index = line.indexOf(mark, from); index >= 0; index = line.indexOf(mark, index)) {
    let end = index + 1
    while (line[end] === mark) end++
    if (end - index === size) return index
    index = end
  }
  return -1
}

/** Whether a table row would end its cell inside `text`: at a pipe that no backslash escapes. */
function cellEnd(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (text[index] === '\\') index++
    else if (text[index] === '|') return true
  }
  return false
}

/** An inline link's destination and title after `](`: the index after its `)`, or -1 when there is none. */
function linkTail(line: string, open: number): number {
  let index = open + 1
  while (line[index] === ' ' || line[index] === '\t') index++
  if (line[index] === '<') return -1
  let depth = 0
  for (; index < line.length; index++) {
    const char = line[index]!
    if (char === '\\') index++
    else if (char === '(') depth++
    else if (char === ')') {
      if (depth === 0) return index + 1
      depth--
    } else if (char === ' ' || char === '\t' || char.charCodeAt(0) < 0x20) break
  }
  while (line[index] === ' ' || line[index] === '\t') index++
  const quote = line[index]
  if (quote !== '"' && quote !== "'" && quote !== '(') return line[index] === ')' && depth === 0 ? index + 1 : -1
  const end = quote === '(' ? ')' : quote
  for (index++; index < line.length; index++) {
    if (line[index] === '\\') index++
    else if (line[index] === end) break
  }
  for (index++; line[index] === ' ' || line[index] === '\t';) index++
  return line[index] === ')' ? index + 1 : -1
}

/**
 * Inline raw HTML outside code spans, read one paragraph's lines at a time. A code span pairs a backtick run with the
 * next run of the same length, also on a later line of the paragraph, and a table cell ends it at a pipe; where this
 * reading cannot tell which characters are code (a run left open, a pipe in a table, a dollar sign that may open math, a
 * link destination holding backticks), every later `<` of the paragraph counts as HTML. On the source's unfinished last
 * line a run left open is one whose end has not arrived yet: nothing follows it to be read differently.
 *
 * Inline math pairs dollar runs the same way and reads no code inside, so a run that may close is a dollar sign that may
 * open math. One with no partner later on its line is text there (「$5」), and the line reads on; only a dollar sign on a
 * later line of the paragraph could still close it, and from that line on nothing is certain. Whatever math that late
 * close makes of the lines before it holds no HTML, so what they were read as stands.
 */
class InlineHtml {
  private uncertain = false
  /** A dollar run of an earlier line of this paragraph that found no partner on its own line. */
  private dollar = false
  constructor(private readonly tables: boolean) {}

  /** A blank line or a fence ends the paragraph. */
  reset(): void {
    this.uncertain = false
    this.dollar = false
  }

  found(line: string, last: boolean): boolean {
    if (this.uncertain) return HTML.test(line)
    if (this.dollar && line.includes('$')) return this.lost(line, 0)
    for (let index = 0; index < line.length;) {
      const char = line[index]
      if (char === '\\') index += 2
      else if (char === '<') {
        if (HTML.test(line.slice(index, index + 2))) return true
        index++
      } else if (char === '`') {
        let end = index + 1
        while (line[end] === '`') end++
        const close = closingRun(line, end - index, end)
        if (close < 0 && last) return false
        if (close < 0 || (this.tables && cellEnd(line.slice(end, close)))) return this.lost(line, end)
        index = close + end - index
      } else if (char === '$') {
        let end = index + 1
        while (line[end] === '$') end++
        if (closingRun(line, end - index, end, '$') >= 0) return this.lost(line, end)
        if (!last) this.dollar = true
        index = end
      } else if (char === ']' && line[index + 1] === '(') {
        const tail = linkTail(line, index + 1)
        if (tail < 0) index++
        else {
          const target = line.slice(index + 2, tail)
          if (HTML.test(target)) return true
          if (/[`$]/u.test(target)) return this.lost(line, tail)
          index = tail
        }
      } else index++
    }
    return false
  }

  private lost(line: string, from: number): boolean {
    this.uncertain = true
    return HTML.test(line.slice(from))
  }
}

/**
 * `source` as the splitter can read it, for the same document: the parser takes CRLF and a lone CR as line ends, as it
 * does LF, and drops a byte order mark at the very start. Offsets into the result are not offsets into `source`.
 */
export function streamSource(source: string): string {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  return text.includes('\r') ? text.replace(/\r\n?/gu, '\n') : text
}

/**
 * Only freeze a prefix after a blank line and the beginning of an independent next block. A trailing blank line alone
 * proves nothing: the next line may continue a list. Syntax that can reach across blocks (a definition, an HTML block,
 * display math) or that this reading cannot place (raw HTML outside code) uses the unchanged full renderer.
 *
 * A block quote never outlives a blank line, so it splits like any other block. Inside a fence only its end counts,
 * except that a fence inside a list item may end where this reading does not see it, so a definition there still counts.
 */
export function splitStreamBlocks(source: string): StreamBlock[] | null {
  if (LINE_CONTEXT.test(source)) return null
  const html = new InlineHtml(TABLE_DELIMITER.test(source))
  const blocks: StreamBlock[] = []
  let from = 0,
    offset = 0,
    blank = false
  let fence: { marker: string; indent: number } | undefined
  const lines = source.split('\n')
  for (const [number, line] of lines.entries()) {
    const lead = CONTAINERS.exec(line)![0].length
    // A fence may also open on a list item's first line; one in a quote ends with the quote, at the next blank line.
    let marker = (FENCE.exec(line) ?? (lead > 0 && !line.slice(0, lead).includes('>') ? LIST_FENCE.exec(line.slice(lead)) : null))?.[1]
    // A backtick fence's info string has no backtick: such a line is a paragraph with code in it, not a fence.
    if (marker?.[0] === '`' && line.slice(line.indexOf(marker) + marker.length).includes('`')) marker = undefined
    if (fence) {
      // Dedenting a container can end its code block; that requires the Markdown parser's container state.
      if (/\S/u.test(line.slice(0, fence.indent))) return null
      if (fence.indent > 0 && line[lead] === '[' && definitionAt(source, offset + lead)) return null
      if (marker?.[0] === fence.marker[0] && marker.length >= fence.marker.length && line.trim() === marker) {
        fence = undefined
        html.reset()
      }
    } else if (line.trim() === '') {
      blank = true
      html.reset()
    } else {
      const first = line[lead]
      if (first === '<' || OPAQUE_BLOCK.test(line.slice(lead))) return null
      if (first === '[' && definitionAt(source, offset + lead)) return null
      if (html.found(line, number === lines.length - 1)) return null
      if (blank && offset > from && !CONTINUATION.test(line)) {
        blocks.push({ start: from, text: source.slice(from, offset) })
        from = offset
      }
      blank = false
      if (marker) {
        fence = { marker, indent: line.indexOf(marker) }
        html.reset()
      }
    }
    offset += line.length + 1
  }
  blocks.push({ start: from, text: source.slice(from) })
  return blocks
}
