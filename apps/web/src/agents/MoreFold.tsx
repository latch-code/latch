import { useState, type ReactNode } from 'react'
import { Collapse, FoldHeader } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy({ more: '更多' }, { more: 'More' })

/**
 * 「更多」: the one fold under a page's lists, for everything on it that waits for nobody. The overview and an Agent's 主页
 * share it. Shut, its header says what is inside: what went wrong in amber, or else a quiet count. What needs the person
 * belongs in 「需要你」 above it, never only in here.
 */
export function MoreFold({
  open,
  onOpenChange,
  warning,
  lock = false,
  summary,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  warning?: string | undefined
  /** The warning names a limit that always stands. */
  lock?: boolean
  summary?: string | undefined
  children: ReactNode
}) {
  // Whoever asked to see something inside (the browser's find, the compose key) scrolls to it at once: no growing box.
  const [revealed, setRevealed] = useState(false)
  return (
    <section className="agent-wb-more" aria-label={COPY.more} data-group="more">
      <FoldHeader
        open={open}
        onOpenChange={next => {
          setRevealed(false)
          onOpenChange(next)
        }}
        meta={
          open ? undefined : warning ? (
            <span className="agent-fold-warn" data-lock={lock ? '' : undefined}>
              {warning}
            </span>
          ) : (
            summary || undefined
          )
        }>
        {COPY.more}
      </FoldHeader>
      <Collapse
        open={open}
        immediate={revealed}
        onReveal={() => {
          setRevealed(true)
          onOpenChange(true)
        }}>
        <div className="agent-wb-more-body">{children}</div>
      </Collapse>
    </section>
  )
}
