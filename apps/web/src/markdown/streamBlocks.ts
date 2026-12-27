/** A source slice with an identity that survives appending to the last block. */
export interface StreamBlock {
  start: number
  text: string
  /** The block holds a link reference definition, which gives meaning to references in every other block. */
  definitions?: true
}

// Line ends the splitter does not read as the parser does.
const LINE_CONTEXT = /[\r﻿]/u
const FENCE = /^ {0,3}(`{3,}|~{3,})/u
const LIST_FENCE = /^(`{3,}|~{3,})/u
const CONTINUATION = /^(?:[ \t]|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$))/u
// A single line that begins with a letter cannot be a list or an indented block. After a blank line,
// even a list marker or indentation starts a new block and cannot change the paragraph already drawn.
const STANDALONE_LINE = /^\p{L}[^\n]*\n+$/u
// Indentation, quote markers and list markers: what may stand before a block's first character on its line.
const CONTAINERS = /^(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$))*/u
// Display math runs across blank lines like a fence: two or more dollar signs and a meta with none.
const MATH_FENCE = /^ {0,3}(\$\$+)/u
const MATH_OPEN = /^ {0,3}\$\$+[^$]*$/u
// What may stand before a block at the top level: up to three spaces.
const TOP_LEVEL = /^ {0,3}$/u
// Other Unicode spaces are content, including a full-width space on its own line.
const MARKDOWN_BLANK = /^[ \t]*$/u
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
 * proves nothing: the next line may continue a list. Syntax that can reach across blocks in a way the blocks cannot
 * carry (a footnote, an HTML block, a definition or display math inside a container) uses the unchanged full renderer.
 * Raw HTML inside a paragraph ends with it, so it splits like any other text.
 *
 * A link reference definition at the top level marks its block (`definitions`): the other blocks are drawn with the
 * definitions before them (`blockSource`). Display math at the top level is a fence of dollar signs.
 *
 * A block quote never outlives a blank line, so it splits like any other block. Inside a fence only its end counts,
 * except that a fence inside a list item may end where this reading does not see it, so a definition there still counts.
 */
export function splitStreamBlocks(source: string): StreamBlock[] | null {
  if (LINE_CONTEXT.test(source)) return null
  const blocks: StreamBlock[] = []
  let from = 0,
    offset = 0,
    blank = false,
    defines = false
  let fence: { marker: string; indent: number } | undefined
  for (const line of source.split('\n')) {
    const lead = CONTAINERS.exec(line)![0].length
    const top = TOP_LEVEL.test(line.slice(0, lead))
    // A fence may also open on a list item's first line; one in a quote ends with the quote, at the next blank line.
    let marker = (FENCE.exec(line) ?? (lead > 0 && !line.slice(0, lead).includes('>') ? LIST_FENCE.exec(line.slice(lead)) : null))?.[1]
    // A backtick fence's info string has no backtick: such a line is a paragraph with code in it, not a fence.
    if (marker?.[0] === '`' && line.slice(line.indexOf(marker) + marker.length).includes('`')) marker = undefined
    if (fence) {
      // Dedenting a container can end its code block; that requires the Markdown parser's container state.
      if (fence.indent > 0 && !MARKDOWN_BLANK.test(line.slice(0, fence.indent))) return null
      if (fence.indent > 0 && line[lead] === '[' && definitionAt(source, offset + lead)) return null
      const closing = fence.marker[0] === '$' ? MATH_FENCE.exec(line)?.[1] : marker
      if (
        closing?.[0] === fence.marker[0]
        && closing.length >= fence.marker.length
        && MARKDOWN_BLANK.test(line.slice(lead + closing.length))
      ) {
        // Four columns of indentation are code at the top level, but may close a fence in a list.
        if (!top) return null
        fence = undefined
      }
    } else if (MARKDOWN_BLANK.test(line)) {
      blank = true
    } else {
      const first = line[lead]
      if (first === '<') return null
      if (line.startsWith('$$', lead)) {
        // Math in a list or a quote ends with its container, which this reading does not follow.
        if (!top) return null
        if (MATH_OPEN.test(line)) marker = MATH_FENCE.exec(line)![1]
      }
      const definition = first === '[' && definitionAt(source, offset + lead)
      // A footnote numbers its calls across the document and gathers its notes at the end: that is the whole parse's.
      if (definition && (!top || line[lead + 1] === '^')) return null
      if (blank && offset > from && (!CONTINUATION.test(line) || STANDALONE_LINE.test(source.slice(from, offset)))) {
        blocks.push({ start: from, text: source.slice(from, offset), ...(defines ? { definitions: true as const } : {}) })
        from = offset
        defines = false
      }
      if (definition) defines = true
      blank = false
      if (marker) fence = { marker, indent: line.indexOf(marker) }
    }
    offset += line.length + 1
  }
  blocks.push({ start: from, text: source.slice(from), ...(defines ? { definitions: true as const } : {}) })
  return blocks
}

/** The definitions every block is drawn with: the text of each block that holds one, in order, ending a block. */
export function definitionContext(blocks: readonly StreamBlock[]): string {
  let context = ''
  for (const block of blocks) if (block.definitions) context += block.text.replace(/\n*$/u, '\n\n')
  return context
}

/**
 * What one block is drawn from: a block that may hold a reference (any `[`) reads after the document's definitions,
 * which draw nothing; a block of definitions draws alone, and draws nothing when it holds only definitions.
 */
export function blockSource(block: StreamBlock, text: string, context: string): string {
  return !block.definitions && context && text.includes('[') ? context + text : text
}
