import { useLayoutEffect, useState, type RefObject } from 'react'
import { isSkipped, observeSize, readAfterCommit } from './sharedResize.ts'

/** A bubble taller than this is cut there, behind a fade with 「显示全部」 (`.user-bubble[data-clamped]` in messages.css). */
const BUBBLE_CLAMP = 176

/**
 * Whether a prompt's words stand taller than the clamp, read before the frame they first show in. Words the browser
 * skips are left for the frame it first draws them in: reading them now would lay out their whole turn, the reply too,
 * and a conversation being opened has many turns out of view. `words` is what the bubble says, `above` what it says first.
 */
export function useTallBubble(bubble: RefObject<HTMLElement | null>, alwaysFits: boolean, words: unknown, above?: unknown): boolean {
  const [tall, setTall] = useState(false)
  useLayoutEffect(() => {
    const element = bubble.current
    if (!element || alwaysFits) return undefined
    const cancel = readAfterCommit(() => {
      if (!isSkipped(element)) setTall(element.scrollHeight > BUBBLE_CLAMP + 1)
    })
    const stop = observeSize(element, entry => {
      // At fractional zoom the clamp itself can measure 175.984375px. Compare in whole CSS pixels like scrollHeight.
      const height = entry.contentRect.height
      if (height > 0) setTall(Math.round(height) >= BUBBLE_CLAMP && element.scrollHeight > BUBBLE_CLAMP + 1)
    })
    return () => {
      cancel()
      stop()
    }
  }, [bubble, alwaysFits, words, above])
  return tall && !alwaysFits
}
