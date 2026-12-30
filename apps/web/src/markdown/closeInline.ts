import { closeStreamingCodexDirective, parseCodexBlockDirective } from '@latch-code/protocol'
import { isEmphasisPunctuation } from './quotedEmphasis.ts'

const whitespace = (value: string | undefined) => value === undefined || /\s/u.test(value)
const punctuation = (value: string | undefined) => value !== undefined && /[\p{P}\p{S}]/u.test(value)
const FENCE = /(?:^|\n)[ \t]*(?:(?:[-+*>]|\d{1,9}[.)])[ \t]+)?(?:`{3,}|~{3,})/u

function charBefore(text: string, index: number): string | undefined {
  if (index <= 0) return undefined
  const low = text.charCodeAt(index - 1)
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2)
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(index - 2, index)
  }
  return text[index - 1]
}

function charAt(text: string, index: number): string | undefined {
  if (index < 0 || index >= text.length) return undefined
  return String.fromCodePoint(text.codePointAt(index)!)
}

function canFlank(marker: string, outside: string | undefined, inside: string | undefined): boolean {
  if (whitespace(inside)) return false
  return !punctuation(inside) || whitespace(outside) || punctuation(outside) || (marker !== '~' && isEmphasisPunctuation(inside))
}

function tableHeader(source: string): string {
  const lines = source.split('\n')
  if (lines.length > 2 || !/^ {0,3}\|/u.test(lines[0]!)) return source
  const separator = lines[1]
  if (separator !== undefined && !/^[|:\-\t ]*$/u.test(separator)) return source
  let result = '',
    code = 0,
    pipes = 0,
    lastPipe = -1
  const header = lines[0]!
  for (let index = 0; index < header.length; index++) {
    const char = header[index]!
    if (char === '\\') {
      const next = charAt(header, index + 1)
      const step = 1 + (next?.length ?? 0)
      result += header.slice(index, index + step)
      index += step - 1
      continue
    }
    if (char === '`') {
      let end = index + 1
      while (header[end] === '`') end++
      const size = end - index
      if (code === size) code = 0
      else if (!code) code = size
      result += header.slice(index, end)
      index = end - 1
    } else if (char === '|' && !code) {
      result += ' '
      pipes++
      lastPipe = index
    } else result += char
  }
  const columns = pipes - (lastPipe === header.trimEnd().length - 1 ? 1 : 0)
  if (
    separator !== undefined
    && /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/u.test(separator)
    && separator
      .trim()
      .replace(/^\||\|$/gu, '')
      .split('|').length === columns
  )
    return source
  return result.trim()
}

function inCode(source: string): boolean {
  let code = 0
  for (let index = 0; index < source.length; index++) {
    if (source[index] === '\\' && !code) {
      const next = charAt(source, index + 1)
      index += next?.length ?? 0
      continue
    }
    if (source[index] !== '`') continue
    let end = index + 1
    while (source[end] === '`') end++
    const size = end - index
    if (code === size) code = 0
    else if (!code) code = size
    index = end - 1
  }
  return code > 0
}

/**
 * A display-only recovery for the current tail, never the stored or copied source. It does not repair HTML, images,
 * math or fences. Escapes, code spans and link destinations keep their literal characters. Ambiguous delimiters stay
 * literal; the final render always uses the author's unmodified Markdown.
 */
export function closeInline(source: string): string {
  if (FENCE.test(source)) return source
  if (source.includes('::')) {
    const headBreak = source.lastIndexOf('\n')
    const lastLine = headBreak < 0 ? source : source.slice(headBreak + 1)
    if (/^ {0,3}::(?:browser|code-comment)/u.test(lastLine) && !(headBreak >= 0 && inCode(source.slice(0, headBreak)))) {
      let prefix = closeStreamingCodexDirective(source)
      const trailingDirectives: string[] = []
      while (true) {
        const lastBreak = prefix.lastIndexOf('\n')
        const tailLine = lastBreak < 0 ? prefix : prefix.slice(lastBreak + 1)
        if (parseCodexBlockDirective(tailLine) === undefined) break
        if (lastBreak >= 0 && inCode(prefix.slice(0, lastBreak))) break
        trailingDirectives.push(tailLine)
        if (lastBreak < 0) return trailingDirectives.reverse().join('\n')
        prefix = prefix.slice(0, lastBreak)
      }
      if (trailingDirectives.length > 0) {
        return `${closeInline(prefix)}\n${trailingDirectives.reverse().join('\n')}`
      }
    }
  }
  let text = tableHeader(source)
  // An unfinished URL never becomes a live partial link. Images remain under the existing image policy.
  const destination = text.lastIndexOf('](')
  const opening = destination < 0 ? -1 : text.lastIndexOf('[', destination)
  if (
    opening >= 0
    && !/[!\\]/u.test(text[opening - 1] ?? '')
    && !/[)\n]/u.test(text.slice(destination + 2))
    && !/[\]\n]/u.test(text.slice(opening + 1, destination))
  ) {
    const before = text.slice(0, opening)
    if (!inCode(before)) text = before + text.slice(opening + 1, destination)
  }
  const open: Array<{ char: string; size: number; at: number; operator: boolean }> = []
  let code = 0,
    codeAt = -1
  for (let index = 0; index < text.length;) {
    // All delimiters are ASCII. Read adjacent Unicode characters only when checking a marker.
    if (text.charCodeAt(index) > 0x7f) {
      index++
      continue
    }
    const char = text[index]!
    if (char === '\\' && !code) {
      const next = charAt(text, index + 1)
      index += 1 + (next?.length ?? 0)
      continue
    }
    if (char === '`') {
      let end = index + 1
      while (text[end] === char) end++
      const size = end - index
      if (code === size) code = 0
      else if (!code) {
        code = size
        codeAt = end
      }
      index = end
      continue
    }
    if (code) {
      index++
      continue
    }
    if (char === ']' && text[index + 1] === '(') {
      let depth = 1
      index += 2
      while (index < text.length && depth) {
        if (text[index] === '\\') {
          const next = charAt(text, index + 1)
          index += 1 + (next?.length ?? 0)
          continue
        }
        if (text[index] === '(') depth++
        if (text[index] === ')') depth--
        index++
      }
      continue
    }
    if (char !== '*' && char !== '_' && char !== '~') {
      index++
      continue
    }
    let end = index + 1
    while (text[end] === char) end++
    let size = end - index
    if (size > 3 || (char === '~' && size !== 2)) {
      index = end
      continue
    }
    const before = charBefore(text, index),
      after = charAt(text, end)
    const left = canFlank(char, before, after)
    const right = canFlank(char, after, before)
    const canOpen = left && (char !== '_' || !right || punctuation(before))
    const canClose = right && (char !== '_' || !left || punctuation(after))
    if (canClose) {
      while (size && open.at(-1)?.char === char) {
        const last = open.at(-1)!
        const used = Math.min(size, last.size)
        last.size -= used
        size -= used
        if (!last.size) open.pop()
      }
    }
    // Let a real closing marker pair normally, but don't invent one for 12*24 or n**2.
    const operator = char === '*' && /[\w)\]}]/u.test(before ?? '') && (after === undefined || /\w/u.test(after))
    if (size && canOpen && open.length < 32) open.push({ char, size, at: end, operator })
    // A marker that has just arrived has no content yet; don't flash it before its first word.
    else if (size && !operator && end === text.length && (size > 1 || whitespace(before) || punctuation(before)))
      text = text.slice(0, index)
    index = end
  }
  if (code) {
    const content = text.slice(codeAt)
    if (!content.trim()) return text.slice(0, codeAt - code)
    const trailing = /`+$/u.exec(text)?.[0].length ?? 0
    if (trailing < code) text += '`'.repeat(code - trailing)
  }
  const closers = open.toReversed().filter(entry => {
    if (entry.operator) return false
    const tail = text.slice(entry.at)
    const trimmed = (/\\+$/u.exec(tail)?.[0].length ?? 0) % 2 === 1 ? tail.slice(0, -1) : tail
    return /[^\s*_~`]/u.test(trimmed)
  })
  // A chunk can stop at "**12 月 ". Don't move a marker into a URL, escape or other inline syntax.
  const single = closers.length === 1 ? closers[0] : undefined
  if (single?.char === '*' && text.endsWith(' ') && !/[^\S ]|[\\`*_~[\]<>$@&:.]/u.test(text.slice(single.at))) {
    const content = text.trimEnd()
    return content + '*'.repeat(single.size) + text.slice(content.length)
  }
  if (closers.length) {
    // An odd run of trailing backslashes would escape the first synthetic closing delimiter.
    if ((/\\+$/u.exec(text)?.[0].length ?? 0) % 2 === 1) text = text.slice(0, -1)
    for (const entry of closers) text += entry.char.repeat(entry.size)
  }
  return text
}
