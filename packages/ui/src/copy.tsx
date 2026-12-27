import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { CheckGlyph, CopyGlyph } from './glyphs/index.tsx'
import { IconButton } from './button.tsx'
import { writeClipboard } from './clipboard.ts'
import { pinLayer, setPopover } from './internal.ts'
import { UI_COPY, useUiLocale } from './locale.ts'

/** How long a copy says 「已复制」; a failure, which has more words, stays longer. */
const COPIED_MS = 1000
const FAILED_MS = 1500

/** Copies through `writeClipboard`; a failure of both ways is reported instead of a false success. */
export function useCopy(copiedMs: number = COPIED_MS): { state: 'idle' | 'copied' | 'failed'; copy: (text: string) => Promise<void> } {
  const [result, setResult] = useState<{ state: 'copied' | 'failed' }>()
  // Timed by an effect: one whose page was hidden meanwhile says it when it shows again, and then lets go.
  useEffect(() => {
    if (!result) return undefined
    const timer = setTimeout(() => setResult(undefined), result.state === 'copied' ? copiedMs : FAILED_MS)
    return () => clearTimeout(timer)
  }, [result, copiedMs])
  const copy = async (text: string) => {
    let state: 'copied' | 'failed'
    try {
      await writeClipboard(text)
      state = 'copied'
    } catch {
      state = 'failed'
    }
    setResult({ state })
  }
  return { state: result?.state ?? 'idle', copy }
}

interface CopyButtonProps {
  text: string
  label?: string
  className?: string
  /** xs (24) in dense rows: a turn's footer, a message's meta row, a section header. */
  size?: 'xs' | 'sm'
  /** Preferred side for both the action's name and the result of copying. */
  tipSide?: 'top' | 'bottom'
}

/**
 * Copies `text`. The icon morphs to a check over --m-micro and 「已复制」 stands anchored to the button for a second; a
 * failure says so there instead, so it never looks like a success. A polite status says the same to screen readers.
 */
export function CopyButton({ text, ...props }: CopyButtonProps) {
  // A live reply changes on every publication. Keep the controls still and copy the last committed text.
  const latest = useRef(text)
  useLayoutEffect(() => {
    latest.current = text
  }, [text])
  return <CopyControl {...props} latest={latest} />
}

const CopyControl = memo(function CopyControl({
  latest,
  label = UI_COPY.copy,
  className,
  size,
  tipSide = 'top',
}: Omit<CopyButtonProps, 'text'> & { latest: RefObject<string> }) {
  useUiLocale()
  const { state, copy } = useCopy()
  const button = useRef<HTMLButtonElement>(null)
  const bubble = useRef<HTMLSpanElement>(null)
  const result = state === 'copied' ? UI_COPY.copied : state === 'failed' ? UI_COPY.copyUnavailable : undefined
  useLayoutEffect(() => {
    const layer = bubble.current
    setPopover(layer, result !== undefined)
    if (result === undefined || !layer || !button.current) return undefined
    return pinLayer(button.current, layer, { align: 'center', side: tipSide, gap: 4 })
  }, [result, tipSide])
  return (
    <>
      <IconButton
        ref={button}
        label={label}
        tipSide={tipSide}
        icon={state === 'copied' ? CheckGlyph : CopyGlyph}
        swap
        size={size}
        className={className ? `ui-copy-button ${className}` : 'ui-copy-button'}
        onClick={() => {
          void copy(latest.current)
        }}
      />
      <span ref={bubble} popover="manual" className="ui-copied" aria-hidden="true">
        {result}
      </span>
      <span className="sr-only" role="status">
        {state === 'copied' ? UI_COPY.copied : state === 'failed' ? UI_COPY.copyFailed : ''}
      </span>
    </>
  )
})
