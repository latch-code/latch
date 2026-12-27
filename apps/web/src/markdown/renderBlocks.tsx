import { Children, Fragment, isValidElement, memo, useDeferredValue, useEffect, useMemo, useState, type ReactNode } from 'react'
import { closeInline } from './closeInline.ts'
import { blockSource, definitionContext, splitStreamBlocks, streamSource, type StreamBlock } from './streamBlocks.ts'

interface CachedBlock {
  source: string
  children: ReactNode[]
  from: number
  settled: boolean
  wrapped: ReactNode[]
}

/**
 * A reply that has to be parsed whole while it arrives (no block of it can be kept) is parsed at most this often once it
 * is long enough for a parse to cost a frame; what arrived meanwhile is drawn when the time is up.
 */
export const WHOLE_PARSE_INTERVAL_MS = 60
const WHOLE_PARSE_MIN_CHARS = 2_000

function childrenOf(element: ReactNode): ReactNode[] {
  return isValidElement<{ children?: ReactNode }>(element) && element.type === Fragment
    ? Children.toArray(element.props.children)
    : Children.toArray(element)
}

export interface StreamingMarkdown {
  (source: string, streaming: boolean): ReactNode | null
  /** Milliseconds until the newest source, held back by the last call, is due to be drawn; 0 when it was drawn. */
  readonly due: number
}

/**
 * Memoizes independent blocks, keeping one flat element sequence even when the final document is parsed in full.
 * `render` is told when its source is a settled document rather than a part of one still arriving.
 */
export function createStreamingMarkdown(
  render: (source: string, settled: boolean) => ReactNode | null,
  wrap: (source: string, child: ReactNode, index: number, settled: boolean, sourceOffset: number) => ReactNode,
  now: () => number = () => performance.now(),
  settledReply?: (source: string, draw: () => ReactNode | null) => ReactNode | null,
): StreamingMarkdown {
  let cache = new Map<number, CachedBlock>()
  let prefix: { blocks: StreamBlock[]; context: string; closed: Map<string, number> } | undefined
  let whole: { source: string; result: ReactNode | null; at: number } | undefined
  let splitCache: { normalized: string; blocks: StreamBlock[] | null } | undefined
  let due = 0

  const splitIncremental = (normalized: string): StreamBlock[] | null => {
    const previous = splitCache
    if (previous && normalized === previous.normalized) return previous.blocks
    if (previous && normalized.startsWith(previous.normalized)) {
      if (previous.blocks === null) {
        splitCache = { normalized, blocks: null }
        return null
      }
      if (previous.blocks.length >= 3) {
        const keepCount = previous.blocks.length - 2
        const resumeAt = previous.blocks[keepCount]!.start
        const tail = splitStreamBlocks(normalized.slice(resumeAt))
        const blocks =
          tail === null
            ? null
            : [...previous.blocks.slice(0, keepCount), ...tail.map(block => ({ ...block, start: block.start + resumeAt }))]
        splitCache = { normalized, blocks }
        return blocks
      }
    }
    const blocks = splitStreamBlocks(normalized)
    splitCache = { normalized, blocks }
    return blocks
  }
  /**
   * The blocks of a source drawn as they would be in the whole document, or undefined when one cannot be: a block of
   * definitions that draws something besides them (text after a definition, or one that turned out not to be one).
   */
  const drawBlocks = (blocks: StreamBlock[], final = false): ReactNode[] | null | undefined => {
    const context = definitionContext(blocks)
    const next = new Map<number, CachedBlock>()
    // splitIncremental preserves object identity only for an unchanged, closed prefix. A new
    // definition can still change references anywhere. Rebuild the index on edits and bound it
    // to the current document even if the tail keeps changing its block boundaries.
    const previous =
      prefix?.context === context && prefix.blocks[0] === blocks[0] && prefix.closed.size <= blocks.length ? prefix : undefined
    prefix = undefined
    const closed = previous?.closed ?? new Map<string, number>()
    const result: ReactNode[] = []
    for (let index = 0; index < blocks.length; index++) {
      const block = blocks[index]!
      const settled = final || index < blocks.length - 1
      let entry = cache.get(block.start)
      if (settled && entry?.settled && previous?.blocks[index] === block) {
        result.push(...entry.wrapped)
        next.set(block.start, entry)
        continue
      }
      // A definition is drawn as written: completing its text for display could turn it into a link.
      const displayed = settled || block.definitions ? block.text : closeInline(block.text)
      const text = blockSource(block, displayed, context)
      // Reference definitions prepended for Markdown resolution are not part of the original message here.
      const sourceOffset = block.start - (text.length - displayed.length)
      if (entry?.source !== text) {
        // Reuse a parse only if that exact source has already been drawn in this frame.
        // Its providers, keys and source offsets still belong to the individual occurrence.
        const at = closed.get(text)
        const repeated = at === undefined ? undefined : next.get(at)
        let children = repeated?.source === text ? repeated.children : undefined
        if (!children) {
          const rendered = render(text, false)
          if (rendered === null) return null
          children = childrenOf(rendered)
        }
        entry = { source: text, children, from: -1, settled, wrapped: [] }
      }
      if (settled && !closed.has(text)) closed.set(text, block.start)
      if (block.definitions && entry.children.length) {
        // Kept, so the next frame reparses only what changed before it falls back again.
        next.set(block.start, entry)
        cache = next
        return undefined
      }
      // The separator has the same context providers as a block. Keep it with that block so one new chunk
      // doesn't recreate the providers between every pair of paragraphs in the reply.
      const separated = entry.children.length > 0 && result.length > 0
      const from = result.length + (separated ? 1 : 0)
      if (entry.from !== from || entry.settled !== settled) {
        const wrapped = entry.children.map((child, offset) => wrap(text, child, from + offset, settled, sourceOffset))
        if (separated) wrapped.unshift(wrap('', '\n', from - 1, true, block.start))
        entry = {
          ...entry,
          from,
          settled,
          wrapped,
        }
      }
      result.push(...entry.wrapped)
      next.set(block.start, entry)
    }
    cache = next
    prefix = { blocks, context, closed }
    return result
  }
  const full = (source: string, settled: boolean) => {
    const rendered = render(source, settled)
    return rendered === null ? null : childrenOf(rendered).map((child, index) => wrap(source, child, index, true, 0))
  }
  const finish = (source: string) => {
    // Recheck the complete, unmodified source, including every boundary in the incremental
    // prefix. A definition, footnote, HTML, math, normalized line ending or uncertain split
    // still needs the parser's document context. Never retain display-only tail completion.
    if (prefix && splitCache?.normalized === source && source.length >= WHOLE_PARSE_MIN_CHARS && !/[<$\r\uFEFF[]/u.test(source)) {
      const blocks = splitStreamBlocks(source)
      const previous = prefix.blocks
      if (
        blocks
        && blocks.length > 1
        && blocks.length === previous.length
        && blocks.every((block, i) => block.start === previous[i]?.start && block.text === previous[i]?.text && !block.definitions)
      ) {
        const nodes = drawBlocks(blocks, true)
        if (nodes) return nodes
      }
    }
    return full(source, true)
  }
  const draw = (source: string, streaming: boolean): ReactNode | null => {
    due = 0
    if (!streaming) {
      const result = settledReply ? settledReply(source, () => finish(source)) : full(source, true)
      splitCache = prefix = whole = undefined
      cache.clear()
      return result
    }
    // CRLF or a leading byte order mark would send every frame to the whole parse; the blocks read the same document with LF.
    const blocks = splitIncremental(streamSource(source))
    const drawn = blocks ? drawBlocks(blocks) : undefined
    if (drawn !== undefined) {
      whole = undefined
      return drawn
    }
    const at = now()
    if (whole && source.length >= WHOLE_PARSE_MIN_CHARS) {
      if (whole.source === source) return whole.result
      const waited = at - whole.at
      if (waited >= 0 && waited < WHOLE_PARSE_INTERVAL_MS && source.startsWith(whole.source)) {
        due = WHOLE_PARSE_INTERVAL_MS - waited
        return whole.result
      }
    }
    if (!blocks) {
      cache = new Map()
      prefix = undefined
    }
    const result = full(source, false)
    whole = { source, result, at }
    return result
  }
  return Object.defineProperty(draw, 'due', { get: () => due }) as StreamingMarkdown
}

// Keep the same parent across settlement, so a code block's controls keep focus. Appending to the tail
// can then skip reconciliation of all the completed groups without adding anything to the DOM.
const GROUP_SIZE = 16
const BlockGroup = memo(
  function BlockGroup({ nodes }: { nodes: ReactNode[] }) {
    return <>{nodes}</>
  },
  (a, b) => a.nodes.length === b.nodes.length && a.nodes.every((node, index) => node === b.nodes[index]),
)

/**
 * Draws `source` through `renderer`, and once more when a held-back source falls due. The commit that ends a reply also
 * settles its turn and lays the conversation out again, so it keeps the blocks already drawn, with the text complete,
 * and the final document check follows in a render of its own. A reply first drawn settled is parsed whole at once.
 */
export function useStreamingMarkdown(renderer: StreamingMarkdown, source: string, streaming: boolean, plain: boolean): ReactNode | null {
  const [fallen, setFallen] = useState(0)
  const [grouped] = useState(streaming)
  const settling = useDeferredValue(streaming)
  const byBlock = streaming || settling
  const rendered = useMemo(
    () => (plain ? null : renderer(source, byBlock)),
    // `fallen` asks for the held-back source again once its time is up.
    [renderer, source, byBlock, plain, fallen],
  )
  const wait = plain ? 0 : renderer.due
  useEffect(() => {
    if (wait <= 0) return
    const timer = setTimeout(() => setFallen(count => count + 1), wait)
    return () => {
      clearTimeout(timer)
    }
  }, [wait, source])
  return useMemo(() => {
    if (!grouped || !Array.isArray(rendered)) return rendered
    const groups: ReactNode[] = []
    for (let i = 0; i < rendered.length; i += GROUP_SIZE) {
      groups.push(<BlockGroup key={i} nodes={rendered.slice(i, i + GROUP_SIZE)} />)
    }
    return groups
  }, [grouped, rendered])
}
