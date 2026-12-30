/**
 * Bounded, linear-time parser for assistant Markdown directives emitted by Codex (`::browser-complete`,
 * `::code-comment`, `:codex-file-citation`, `:codex-followup`). Keeps ordinary Markdown, CSS `::before`,
 * scope operators (`std::vec::Vec`), unknown directives, and fenced/inline code untouched.
 */

export type CodexBlockDirective =
  | {
      kind: 'browser-complete'
      title?: string
    }
  | {
      kind: 'code-comment'
      title?: string
      body?: string
      file?: string
      start?: number
      end?: number
      priority?: number
    }

export type CodexInlineDirective =
  | {
      kind: 'codex-file-citation'
      path: string
      label?: string
      start?: number
      end?: number
    }
  | {
      kind: 'codex-followup'
      label?: string
      prompt?: string
    }

export type CodexInlineSegment = { kind: 'text'; value: string } | { kind: 'directive'; directive: CodexInlineDirective }

const MAX_LABEL_CHARS = 512
const MAX_ATTR_BLOCK_CHARS = 4_096
const MAX_ATTRS = 16
const MAX_LINE_NUMBER = 10_000_000

const BLOCK_PREFIX = /^ {0,3}::(browser-complete|code-comment)(?=$|[ \t[{])/u
const INLINE_TRIGGER = /:(?:codex-file-citation|codex-followup)/u
const ANY_DIRECTIVE_QUICK = /::(?:browser-complete|code-comment)\b|:(?:codex-file-citation|codex-followup)\b/u
const BROWSER_COMPLETE_STREAM_PREFIX = /^ {0,3}::browser(?:-[a-z]*)?$/u
const FENCE_OPEN = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/u
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u

/** Fast O(1)-ish check before running any AST walk or line rewrite. */
export function hasCodexDirectiveSyntax(text: string): boolean {
  return (text.includes('::') || text.includes(':codex-')) && ANY_DIRECTIVE_QUICK.test(text)
}

function isAttrKeyChar(code: number, first: boolean): boolean {
  if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f) return true
  if (first) return false
  return (code >= 0x30 && code <= 0x39) || code === 0x2d
}

function isWordBoundaryBefore(char: string | undefined): boolean {
  if (char === undefined) return true
  return !/[A-Za-z0-9_:-]/u.test(char)
}

/** Reads an optional `[label]` directly at `start`. Returns undefined when absent or malformed. */
function parseBracketLabel(source: string, start: number): { label: string; end: number } | undefined {
  if (source[start] !== '[') return undefined
  const limit = Math.min(source.length, start + MAX_LABEL_CHARS + 2)
  let out = ''
  for (let i = start + 1; i < limit; i++) {
    const ch = source[i]
    if (ch === '\n' || ch === '\r') return undefined
    if (ch === '\\' && i + 1 < limit) {
      const next = source[i + 1]
      if (next === '\n' || next === '\r') return undefined
      out += next
      i++
      continue
    }
    if (ch === '[') return undefined
    if (ch === ']') return { label: out, end: i + 1 }
    out += ch
  }
  return undefined
}

/** Reads `{key="value" ...}` directly at `start`. Rejects raw newlines and unbounded blocks. */
function parseAttributeBlock(source: string, start: number): { attrs: Map<string, string>; end: number } | undefined {
  if (source[start] !== '{') return undefined
  const limit = Math.min(source.length, start + MAX_ATTR_BLOCK_CHARS)
  const attrs = new Map<string, string>()
  let count = 0
  let i = start + 1

  while (i < limit) {
    while (i < limit && (source[i] === ' ' || source[i] === '\t' || source[i] === ',')) i++
    if (i >= limit) return undefined
    const ch = source[i]
    if (ch === '}') return { attrs, end: i + 1 }
    if (ch === '\n' || ch === '\r') return undefined
    if (++count > MAX_ATTRS) return undefined

    // Attribute key.
    const keyStart = i
    if (!isAttrKeyChar(source.charCodeAt(i), true)) return undefined
    i++
    while (i < limit && i - keyStart < 32 && isAttrKeyChar(source.charCodeAt(i), false)) i++
    const key = source.slice(keyStart, i)

    while (i < limit && (source[i] === ' ' || source[i] === '\t')) i++
    if (i >= limit) return undefined

    let value = ''
    if (source[i] === '=') {
      i++
      while (i < limit && (source[i] === ' ' || source[i] === '\t')) i++
      if (i >= limit) return undefined
      const quote = source[i]
      if (quote === '"' || quote === "'") {
        i++
        let closed = false
        while (i < limit) {
          const c = source[i]
          if (c === '\n' || c === '\r') return undefined
          if (c === '\\' && i + 1 < limit) {
            const esc = source[i + 1]
            if (esc === '\n' || esc === '\r') return undefined
            value += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc === 'r' ? '' : esc
            i += 2
            continue
          }
          if (c === quote) {
            i++
            closed = true
            break
          }
          value += c
          i++
        }
        if (!closed) return undefined
      } else {
        const valueStart = i
        while (i < limit) {
          const c = source[i]
          if (c === ' ' || c === '\t' || c === ',' || c === '}') break
          if (c === '\n' || c === '\r' || c === '"' || c === "'" || c === '{' || c === '<' || c === '>') return undefined
          i++
        }
        if (i === valueStart) return undefined
        value = source.slice(valueStart, i)
      }
      // Require delimiter or closing brace after a value.
      if (i < limit && source[i] !== ' ' && source[i] !== '\t' && source[i] !== ',' && source[i] !== '}') return undefined
    } else if (source[i] !== ' ' && source[i] !== '\t' && source[i] !== ',' && source[i] !== '}') {
      return undefined
    }

    attrs.set(key, value)
  }
  return undefined
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!/^[1-9]\d{0,7}$/u.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_LINE_NUMBER ? value : undefined
}

function parsePriority(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const match = /^p?([0-3])$/iu.exec(raw.trim())
  return match ? Number(match[1]) : undefined
}

function cleanText(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  return trimmed ? trimmed : undefined
}

/** Appends a `#L<start>` or `#L<start>-L<end>` position suffix when `path` does not already carry one. */
export function formatCodexFileTarget(path: string, start?: number, end?: number): string {
  const trimmed = path.trim()
  if (!trimmed || start === undefined) return trimmed
  if (/(?:#L[1-9]\d*|:[1-9]\d*)$/iu.test(trimmed)) return trimmed
  return end !== undefined && end > start ? `${trimmed}#L${start}-L${end}` : `${trimmed}#L${start}`
}

/**
 * Parses a single standalone line as a Codex leaf block directive (`::browser-complete` or `::code-comment`).
 * Returns `undefined` for ordinary text, multi-line strings, trailing prose, or malformed attributes.
 */
export function parseCodexBlockDirective(line: string): CodexBlockDirective | undefined {
  if (!line || line.includes('\n') || line.includes('\r')) return undefined
  const match = BLOCK_PREFIX.exec(line)
  if (!match) return undefined
  const name = match[1]
  let at = match[0].length

  let label: string | undefined
  if (line[at] === '[') {
    const parsed = parseBracketLabel(line, at)
    if (!parsed) return undefined
    label = cleanText(parsed.label)
    at = parsed.end
  }

  let attrs: Map<string, string> | undefined
  if (line[at] === '{') {
    const parsed = parseAttributeBlock(line, at)
    if (!parsed) return undefined
    attrs = parsed.attrs
    at = parsed.end
  }

  // Only trailing horizontal whitespace may follow a leaf block directive.
  if (!/^[ \t]*$/u.test(line.slice(at))) return undefined

  if (name === 'browser-complete') {
    const title = cleanText(attrs?.get('title')) ?? label
    return title ? { kind: 'browser-complete', title } : { kind: 'browser-complete' }
  }

  // `::code-comment` requires an attribute block with at least a title or body.
  if (!attrs) return undefined
  const title = cleanText(attrs.get('title')) ?? label
  const body = cleanText(attrs.get('body'))
  if (!title && !body) return undefined
  const file = cleanText(attrs.get('file')) ?? cleanText(attrs.get('path'))
  const start = parsePositiveInt(attrs.get('start') ?? attrs.get('line'))
  const rawEnd = parsePositiveInt(attrs.get('end'))
  const end = start !== undefined && rawEnd !== undefined && rawEnd >= start ? rawEnd : undefined
  const priority = parsePriority(attrs.get('priority'))
  return {
    kind: 'code-comment',
    ...(title ? { title } : {}),
    ...(body ? { body } : {}),
    ...(file ? { file } : {}),
    ...(start !== undefined ? { start } : {}),
    ...(end !== undefined ? { end } : {}),
    ...(priority !== undefined ? { priority } : {}),
  }
}

function parseInlineAt(text: string, colonStart: number): { directive: CodexInlineDirective; end: number } | undefined {
  if (!isWordBoundaryBefore(text[colonStart - 1])) return undefined
  let at = colonStart
  // Accept standard single-colon inline syntax (`:codex-…`) and occasional double-colon emission (`::codex-…`), never `:::`.
  if (text[at] !== ':') return undefined
  at++
  if (text[at] === ':') at++
  if (text[at] === ':') return undefined

  let kind: CodexInlineDirective['kind']
  if (text.startsWith('codex-file-citation', at)) {
    kind = 'codex-file-citation'
    at += 'codex-file-citation'.length
  } else if (text.startsWith('codex-followup', at)) {
    kind = 'codex-followup'
    at += 'codex-followup'.length
  } else {
    return undefined
  }
  if (text[at] !== '[' && text[at] !== '{') return undefined

  let label: string | undefined
  if (text[at] === '[') {
    const parsed = parseBracketLabel(text, at)
    if (!parsed) return undefined
    label = cleanText(parsed.label)
    at = parsed.end
  }

  let attrs: Map<string, string> | undefined
  if (text[at] === '{') {
    const parsed = parseAttributeBlock(text, at)
    if (!parsed) return undefined
    attrs = parsed.attrs
    at = parsed.end
  }

  if (kind === 'codex-file-citation') {
    const path = cleanText(attrs?.get('path')) ?? cleanText(attrs?.get('file'))
    if (!path) return undefined
    const start = parsePositiveInt(attrs?.get('start') ?? attrs?.get('line'))
    const rawEnd = parsePositiveInt(attrs?.get('end'))
    const end = start !== undefined && rawEnd !== undefined && rawEnd >= start ? rawEnd : undefined
    return {
      directive: {
        kind: 'codex-file-citation',
        path,
        ...(label ? { label } : {}),
        ...(start !== undefined ? { start } : {}),
        ...(end !== undefined ? { end } : {}),
      },
      end: at,
    }
  }

  const prompt = cleanText(attrs?.get('prompt'))
  if (!label && !prompt) return undefined
  return {
    directive: {
      kind: 'codex-followup',
      ...(label ? { label } : {}),
      ...(prompt ? { prompt } : {}),
    },
    end: at,
  }
}

/**
 * Splits a plain text segment (already outside code spans and links) into text and Codex inline directives.
 * Returns `undefined` when no valid directive is found.
 */
export function scanCodexInlineDirectives(text: string): CodexInlineSegment[] | undefined {
  if (!text.includes(':codex-') || !INLINE_TRIGGER.test(text)) return undefined
  const out: CodexInlineSegment[] = []
  let cursor = 0
  let searchFrom = 0
  let matched = false

  while (searchFrom < text.length) {
    const hit = text.indexOf(':codex-', searchFrom)
    if (hit < 0) break
    const colonStart = hit > 0 && text[hit - 1] === ':' ? hit - 1 : hit
    const parsed = parseInlineAt(text, colonStart)
    if (!parsed) {
      searchFrom = hit + 7
      continue
    }
    if (colonStart > cursor) out.push({ kind: 'text', value: text.slice(cursor, colonStart) })
    out.push({ kind: 'directive', directive: parsed.directive })
    cursor = parsed.end
    searchFrom = parsed.end
    matched = true
  }

  if (!matched) return undefined
  if (cursor < text.length) out.push({ kind: 'text', value: text.slice(cursor) })
  return out
}

/**
 * Display-only streaming helper: closes an unfinished trailing `::browser-complete{…` or `::code-comment{…` line
 * so raw directive markup does not flash mid-stream. Never applied to settled text.
 */
export function closeStreamingCodexDirective(source: string): string {
  const breakAt = source.lastIndexOf('\n')
  const tail = breakAt < 0 ? source : source.slice(breakAt + 1)
  if (!tail.includes('::')) return source

  // Hide a streaming prefix like `::browser-` once it is unambiguously headed for `::browser-complete`.
  if (BROWSER_COMPLETE_STREAM_PREFIX.test(tail) && '::browser-complete'.startsWith(tail.trimStart())) {
    const indent = /^ {0,3}/u.exec(tail)?.[0] ?? ''
    return (breakAt < 0 ? '' : source.slice(0, breakAt + 1)) + `${indent}::browser-complete{}`
  }

  const match = BLOCK_PREFIX.exec(tail)
  if (!match) return source
  if (parseCodexBlockDirective(tail)) return source

  const name = match[1]
  let at = match[0].length
  if (tail[at] === '[') {
    const parsed = parseBracketLabel(tail, at)
    if (!parsed) return source
    at = parsed.end
  }
  if (tail[at] !== '{') return source

  const braceStart = at
  const head = tail.slice(0, braceStart + 1)
  let i = braceStart + 1
  const closedParts: string[] = []

  while (i < tail.length) {
    while (i < tail.length && (tail[i] === ' ' || tail[i] === '\t' || tail[i] === ',')) i++
    if (i >= tail.length) break
    if (tail[i] === '}') return source

    const attrStart = i
    if (!isAttrKeyChar(tail.charCodeAt(i), true)) break
    i++
    while (i < tail.length && i - attrStart < 32 && isAttrKeyChar(tail.charCodeAt(i), false)) i++
    while (i < tail.length && (tail[i] === ' ' || tail[i] === '\t')) i++
    if (i >= tail.length || tail[i] !== '=') break
    i++
    while (i < tail.length && (tail[i] === ' ' || tail[i] === '\t')) i++
    if (i >= tail.length) break

    const quote = tail[i]
    if (quote === '"' || quote === "'") {
      i++
      let closed = false
      let danglingEscape = false
      while (i < tail.length) {
        const c = tail[i]
        if (c === '\\') {
          if (i + 1 < tail.length) {
            i += 2
            continue
          }
          danglingEscape = true
          i++
          break
        }
        if (c === quote) {
          i++
          closed = true
          break
        }
        i++
      }
      const rawAttr = tail.slice(attrStart, danglingEscape ? i - 1 : i)
      closedParts.push(closed ? rawAttr : `${rawAttr}${quote}`)
      if (!closed) break
    } else {
      const valueStart = i
      while (i < tail.length && tail[i] !== ' ' && tail[i] !== '\t' && tail[i] !== ',' && tail[i] !== '}') i++
      if (i > valueStart) closedParts.push(tail.slice(attrStart, i))
      if (i >= tail.length) break
    }
  }

  const candidate = `${head}${closedParts.join(' ')}}`
  const parsed = parseCodexBlockDirective(candidate)
  if (!parsed) return name === 'browser-complete' ? `${breakAt < 0 ? '' : source.slice(0, breakAt + 1)}${head}}` : source
  return `${breakAt < 0 ? '' : source.slice(0, breakAt + 1)}${candidate}`
}

/** Human-readable plain text of a block directive for excerpts, notifications, and Markdown exports. */
export function formatCodexBlockDirectiveText(directive: CodexBlockDirective, browserCompleteFallback = ''): string {
  if (directive.kind === 'browser-complete') return directive.title ?? browserCompleteFallback
  const headParts: string[] = []
  if (directive.priority !== undefined && !(directive.title && /^\[?P[0-3]\]?\b/iu.test(directive.title))) {
    headParts.push(`[P${directive.priority}]`)
  }
  if (directive.title) headParts.push(directive.title)
  const location = directive.file ? formatCodexFileTarget(directive.file, directive.start, directive.end) : undefined
  const head = headParts.join(' ')
  const segments = [head, directive.body].filter(Boolean)
  const text = segments.join(' — ')
  if (location && text) return `${text} (${location})`
  return text || location || ''
}

/** Human-readable plain text of an inline directive for excerpts, notifications, and Markdown exports. */
export function formatCodexInlineDirectiveText(directive: CodexInlineDirective): string {
  if (directive.kind === 'codex-file-citation') {
    return directive.label ?? formatCodexFileTarget(directive.path, directive.start, directive.end)
  }
  return directive.label ?? directive.prompt ?? ''
}

function replaceInlineOutsideCode(line: string): string {
  if (!line.includes(':codex-')) return line
  let out = ''
  let index = 0
  while (index < line.length) {
    const run = /`+/u.exec(line.slice(index))
    const end = run ? index + run.index : line.length
    const chunk = line.slice(index, end)
    const segments = scanCodexInlineDirectives(chunk)
    out += segments
      ? segments.map(seg => (seg.kind === 'text' ? seg.value : formatCodexInlineDirectiveText(seg.directive))).join('')
      : chunk
    if (!run) break
    const close = line[end - 1] === '\\' ? -1 : line.indexOf(run[0], end + run[0].length)
    const stop = close === -1 ? end + run[0].length : close + run[0].length
    out += line.slice(end, stop)
    index = stop
  }
  return out
}

/**
 * Replaces Codex Markdown directives outside fenced and inline code with concise human-readable text.
 * Used for notification excerpts, summaries, and Markdown export.
 */
export function replaceCodexDirectivesForText(text: string, options?: { browserCompleteFallback?: string }): string {
  if (!hasCodexDirectiveSyntax(text)) return text
  let fence: string | null = null
  const lines = text.split('\n').map(line => {
    const withoutCr = line.endsWith('\r') ? line.slice(0, -1) : line
    const cr = line.endsWith('\r') ? '\r' : ''
    if (fence !== null) {
      const marker = FENCE_CLOSE.exec(withoutCr)?.[1]
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null
      return line
    }
    const opened = FENCE_OPEN.exec(withoutCr)
    if (opened) {
      fence = opened[1] ?? opened[2] ?? null
      return line
    }
    const block = parseCodexBlockDirective(withoutCr)
    if (block) return formatCodexBlockDirectiveText(block, options?.browserCompleteFallback ?? '') + cr
    return replaceInlineOutsideCode(withoutCr) + cr
  })
  return lines.join('\n')
}
