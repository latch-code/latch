import { Children, Fragment, isValidElement, type ReactNode } from 'react'
import { closeInline } from './closeInline.ts'
import { splitStreamBlocks } from './streamBlocks.ts'

interface CachedBlock {
  source: string
  children: ReactNode[]
  from: number
  settled: boolean
  wrapped: ReactNode[]
}

function childrenOf(element: ReactNode): ReactNode[] {
  return isValidElement<{ children?: ReactNode }>(element) && element.type === Fragment
    ? Children.toArray(element.props.children)
    : Children.toArray(element)
}

/** Memoizes independent blocks, keeping one flat element sequence even when the final document is parsed in full. */
export function createStreamingMarkdown(
  render: (source: string) => ReactNode | null,
  wrap: (source: string, child: ReactNode, index: number, settled: boolean) => ReactNode,
) {
  let cache = new Map<number, CachedBlock>()
  return (source: string, streaming: boolean): ReactNode | null => {
    const blocks = streaming ? splitStreamBlocks(source) : null
    if (!blocks) {
      cache = new Map()
      const rendered = render(source)
      return rendered === null ? null : childrenOf(rendered).map((child, index) => wrap(source, child, index, true))
    }
    const next = new Map<number, CachedBlock>()
    const result: ReactNode[] = []
    for (const [index, block] of blocks.entries()) {
      const settled = index < blocks.length - 1
      const text = settled ? block.text : closeInline(block.text)
      let entry = cache.get(block.start)
      if (entry?.source !== text) {
        const rendered = render(text)
        if (rendered === null) return null
        entry = { source: text, children: childrenOf(rendered), from: -1, settled, wrapped: [] }
      }
      if (entry.children.length && result.length) result.push(wrap('', '\n', result.length, true))
      if (entry.from !== result.length || entry.settled !== settled) {
        const from = result.length
        entry = {
          ...entry,
          from,
          settled,
          wrapped: entry.children.map((child, offset) => wrap(text, child, from + offset, settled)),
        }
      }
      result.push(...entry.wrapped)
      next.set(block.start, entry)
    }
    cache = next
    return result
  }
}
