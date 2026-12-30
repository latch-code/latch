import {
  hasCodexDirectiveSyntax,
  parseCodexBlockDirective,
  scanCodexInlineDirectives,
  type CodexBlockDirective,
  type CodexInlineDirective,
} from '@latch-code/protocol'

interface MarkdownNode {
  type: string
  value?: string
  data?: { hName?: string; hProperties?: Record<string, unknown> }
  children?: MarkdownNode[]
  position?: { start: { offset?: number }; end: { offset?: number } }
}

const BLOCK_LINE_HINT = /::(?:browser-complete|code-comment)\b/u
const SKIP_INLINE_PARENTS = new Set([
  'code',
  'inlineCode',
  'link',
  'linkReference',
  'definition',
  'image',
  'imageReference',
  'html',
  'codexDirectiveBlock',
  'codexDirectiveInline',
])

function blockDirectiveNode(directive: CodexBlockDirective): MarkdownNode {
  if (directive.kind === 'browser-complete') {
    return {
      type: 'codexDirectiveBlock',
      data: {
        hName: 'div',
        hProperties: {
          'data-codex-directive': 'browser-complete',
          ...(directive.title ? { 'data-directive-title': directive.title } : {}),
        },
      },
    }
  }
  return {
    type: 'codexDirectiveBlock',
    data: {
      hName: 'div',
      hProperties: {
        'data-codex-directive': 'code-comment',
        ...(directive.title ? { 'data-directive-title': directive.title } : {}),
        ...(directive.body ? { 'data-directive-body': directive.body } : {}),
        ...(directive.file ? { 'data-directive-file': directive.file } : {}),
        ...(directive.start !== undefined ? { 'data-directive-start': String(directive.start) } : {}),
        ...(directive.end !== undefined ? { 'data-directive-end': String(directive.end) } : {}),
        ...(directive.priority !== undefined ? { 'data-directive-priority': String(directive.priority) } : {}),
      },
    },
  }
}

function inlineDirectiveNode(directive: CodexInlineDirective): MarkdownNode {
  if (directive.kind === 'codex-file-citation') {
    return {
      type: 'codexDirectiveInline',
      data: {
        hName: 'span',
        hProperties: {
          'data-codex-directive': 'codex-file-citation',
          'data-directive-path': directive.path,
          ...(directive.label ? { 'data-directive-label': directive.label } : {}),
          ...(directive.start !== undefined ? { 'data-directive-start': String(directive.start) } : {}),
          ...(directive.end !== undefined ? { 'data-directive-end': String(directive.end) } : {}),
        },
      },
    }
  }
  return {
    type: 'codexDirectiveInline',
    data: {
      hName: 'span',
      hProperties: {
        'data-codex-directive': 'codex-followup',
        ...(directive.label ? { 'data-directive-label': directive.label } : {}),
        ...(directive.prompt ? { 'data-directive-prompt': directive.prompt } : {}),
      },
    },
  }
}

function countLineFeeds(source: string, from: number, to: number): number {
  let count = 0
  for (let i = from; i < to; i++) {
    if (source.charCodeAt(i) === 0x0a) count++
  }
  return count
}

function sliceParagraphChildren(children: readonly MarkdownNode[], source: string, from: number, to: number): MarkdownNode[] {
  const out: MarkdownNode[] = []
  for (const child of children) {
    const cStart = child.position?.start.offset
    const cEnd = child.position?.end.offset
    if (cStart === undefined || cEnd === undefined) continue
    if (cEnd <= from || cStart >= to) continue
    if (cStart >= from && cEnd <= to) {
      out.push(child)
      continue
    }
    if (child.type === 'text' && child.value !== undefined) {
      const overlapStart = Math.max(cStart, from)
      const overlapEnd = Math.min(cEnd, to)
      const skipLines = countLineFeeds(source, cStart, overlapStart)
      const keepLines = countLineFeeds(source, overlapStart, overlapEnd) + 1
      const sliced = child.value
        .split('\n')
        .slice(skipLines, skipLines + keepLines)
        .join('\n')
      if (sliced) out.push({ type: 'text', value: sliced })
    } else if (child.children && child.children.length > 0) {
      // Preserve inline nodes (e.g. emphasis or links) that straddle an extracted directive line.
      const nested = sliceParagraphChildren(child.children, source, from, to)
      if (nested.length > 0) out.push({ ...child, children: nested })
    } else if (child.type !== 'break') {
      const fallback = source.slice(Math.max(cStart, from), Math.min(cEnd, to))
      if (fallback) out.push({ type: 'text', value: fallback })
    }
  }
  // Drop stray leading/trailing line breaks left where a directive line was extracted.
  while (out.length > 0 && out[0].type === 'text' && /^[\r\n]+$/u.test(out[0].value ?? '')) out.shift()
  while (out.length > 0 && out.at(-1)!.type === 'text' && /^[\r\n]+$/u.test(out.at(-1)!.value ?? '')) out.pop()
  if (out[0]?.type === 'text' && out[0].value) out[0] = { ...out[0], value: out[0].value.replace(/^[\r\n]+/u, '') }
  const last = out.at(-1)
  if (last?.type === 'text' && last.value) out[out.length - 1] = { ...last, value: last.value.replace(/[\r\n]+$/u, '') }
  return out
}

function splitParagraphDirectives(node: MarkdownNode, source: string): MarkdownNode[] | undefined {
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  if (start === undefined || end === undefined || end <= start) return undefined
  const raw = source.slice(start, end)
  if (!BLOCK_LINE_HINT.test(raw)) return undefined

  if (!raw.includes('\n') && !raw.includes('\r')) {
    const parsed = parseCodexBlockDirective(raw)
    return parsed ? [blockDirectiveNode(parsed)] : undefined
  }

  const lines: Array<{ start: number; end: number; text: string; directive: CodexBlockDirective | undefined }> = []
  let offset = start
  for (const part of raw.split('\n')) {
    const lineText = part.endsWith('\r') ? part.slice(0, -1) : part
    const lineEnd = offset + lineText.length
    lines.push({ start: offset, end: lineEnd, text: lineText, directive: parseCodexBlockDirective(lineText) })
    offset += part.length + 1
  }
  if (!lines.some(line => line.directive)) return undefined

  const chunks: Array<{ kind: 'directive'; directive: CodexBlockDirective } | { kind: 'prose'; from: number; to: number }> = []
  for (const line of lines) {
    if (line.directive) {
      chunks.push({ kind: 'directive', directive: line.directive })
      continue
    }
    if (!line.text.trim()) continue
    const prev = chunks.at(-1)
    if (prev?.kind === 'prose') prev.to = line.end
    else chunks.push({ kind: 'prose', from: line.start, to: line.end })
  }

  const children = node.children ?? []
  const replacement: MarkdownNode[] = []
  for (const chunk of chunks) {
    if (chunk.kind === 'directive') {
      replacement.push(blockDirectiveNode(chunk.directive))
    } else {
      const sliced = sliceParagraphChildren(children, source, chunk.from, chunk.to)
      if (sliced.length > 0) replacement.push({ type: 'paragraph', children: sliced })
    }
  }
  return replacement
}

function rewriteInlineDirectives(parent: MarkdownNode): void {
  const children = parent.children
  if (!children || SKIP_INLINE_PARENTS.has(parent.type)) return
  let next: MarkdownNode[] | undefined
  for (let index = 0; index < children.length; index++) {
    const child = children[index]
    if (child.type === 'text' && child.value) {
      const segments = scanCodexInlineDirectives(child.value)
      if (segments) {
        next ??= children.slice(0, index)
        for (const segment of segments) {
          next.push(segment.kind === 'text' ? { type: 'text', value: segment.value } : inlineDirectiveNode(segment.directive))
        }
        continue
      }
    } else {
      rewriteInlineDirectives(child)
    }
    if (next) next.push(child)
  }
  if (next) parent.children = next
}

/**
 * Remark plugin for replies: transforms known Codex assistant Markdown directives (`::browser-complete`,
 * `::code-comment`, `:codex-file-citation`, `:codex-followup`) into structured HAST nodes so replies render cleanly
 * instead of leaking raw directive syntax. Runs after `limitDepth`, which bounds tree recursion.
 */
export function codexDirectives() {
  return (tree: MarkdownNode, file?: { value?: unknown }) => {
    const source = typeof file?.value === 'string' ? file.value : ''
    if (!source || !hasCodexDirectiveSyntax(source)) return

    const walkBlocks = (parent: MarkdownNode) => {
      const children = parent.children
      if (!children || SKIP_INLINE_PARENTS.has(parent.type)) return
      let next: MarkdownNode[] | undefined
      for (let index = 0; index < children.length; index++) {
        const child = children[index]
        if (child.type === 'paragraph' && source) {
          const split = splitParagraphDirectives(child, source)
          if (split) {
            next ??= children.slice(0, index)
            for (const block of split) {
              if (block.type === 'paragraph') rewriteInlineDirectives(block)
              next.push(block)
            }
            continue
          }
        }
        if (child.type === 'paragraph' || child.type === 'heading' || child.type === 'tableCell') {
          rewriteInlineDirectives(child)
        } else {
          walkBlocks(child)
        }
        if (next) next.push(child)
      }
      if (next) parent.children = next
    }

    walkBlocks(tree)
  }
}
