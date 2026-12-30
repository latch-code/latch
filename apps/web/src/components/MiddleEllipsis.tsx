import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Tooltip, isLayoutMoving, watchLayoutMoving } from '@latch-code/ui'
import { escapeHiddenCharacters } from './VisibleText.tsx'

/** Where a path or command is cut: before its last two parts when they are short, else before the last one. */
function tailStart(text: string): number {
  const parts = text.split('/')
  const two = parts.slice(-2).join('/')
  const tail = two.length <= 24 && parts.length > 2 ? two : (parts.at(-1) ?? '')
  return Math.max(0, text.length - Math.min(tail.length + 1, 24))
}

/**
 * Where a branch name is cut: before its last word when that is short (`-history-scroll`), else before its last 12
 * characters, so a few of its first characters (`fix/stud…`) stay beside it.
 */
function branchTailStart(text: string): number {
  const room = 16
  // A short name is not cut in two: its end gives way, as any short text's does.
  if (text.length <= room + 4) return 0
  for (let at = text.length - room; at < text.length - 4; at++) if ('/-_.'.includes(text[at] ?? '')) return at
  return text.length - 12
}

/** A box that clips its text: wider inside than it is shown. Inline boxes have no width of their own and never clip. */
const clips = (element: Element) => element.clientWidth > 0 && element.scrollWidth - element.clientWidth > 1

/**
 * Whether a line of text is cut short where it stands now: the element or one of its parts clips. Measured once the
 * browser has laid it out, and again whenever its box changes size or `text` changes, so a hover can say the whole text
 * only when some of it is hidden. Nothing drawn depends on it, so the page is never laid out for it.
 */
export function useCutText<T extends HTMLElement>(text: unknown): readonly [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null)
  const [cut, setCut] = useState(false)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element || typeof ResizeObserver !== 'function') return undefined
    let deferred = false
    let settleFrame = 0
    const measure = () => {
      setCut(clips(element) || [...element.children].some(clips))
    }
    const observer = new ResizeObserver(() => {
      if (isLayoutMoving()) {
        deferred = true
        return
      }
      measure()
    })
    const unwatch = watchLayoutMoving(() => {
      if (!isLayoutMoving() && deferred) {
        deferred = false
        if (!settleFrame) {
          settleFrame = requestAnimationFrame(() => {
            settleFrame = 0
            measure()
          })
        }
      }
    })
    observer.observe(element)
    for (const part of element.children) observer.observe(part)
    return () => {
      if (settleFrame) cancelAnimationFrame(settleFrame)
      unwatch()
      observer.disconnect()
    }
  }, [text])
  return [ref, cut] as const
}

/**
 * A path or command on one line that keeps its end in view: when the line is too narrow, the middle gives way to an
 * ellipsis. The whole text is what assistive technology reads, and the hover while some of it is cut, unless `title`
 * is false (inside a `Tooltip` that already has it).
 */
export function MiddleEllipsis({
  text,
  className,
  title = true,
  tail = 'path',
}: {
  text: string
  className?: string
  title?: boolean
  /** What stays in view: a path's last parts, or a branch name's last word. */
  tail?: 'path' | 'branch'
}) {
  const [ref, cut] = useCutText<HTMLSpanElement>(text)
  const at = tail === 'branch' ? branchTailStart(text) : tailStart(text)
  return (
    <Tooltip content={title && cut ? text : undefined} describe={false}>
      <span ref={ref} className={className ? `middle-ellipsis ${className}` : 'middle-ellipsis'}>
        <span className="middle-ellipsis-head">{text.slice(0, at)}</span>
        <span className="middle-ellipsis-tail">{text.slice(at)}</span>
      </span>
    </Tooltip>
  )
}

/**
 * A branch name as the Host read it, on one line: a long one loses its middle, so the part that tells branches apart
 * (`…-history-scroll`) stays. Hidden characters show as `\u{…}`.
 */
export function BranchName({ branch, title = false, className }: { branch: string; title?: boolean; className?: string }) {
  return (
    <MiddleEllipsis
      text={escapeHiddenCharacters(branch)}
      title={title}
      tail="branch"
      className={className ? `branch-name ${className}` : 'branch-name'}
    />
  )
}
