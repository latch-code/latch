import { useLayoutEffect, useState } from 'react'
import { OPENING_HOLD_MS } from '../components/FileReferences.tsx'

/**
 * Whether the page is still opening and draws nothing of its own: until the Host has answered or cannot be reached, and
 * then for a moment while the session it opens on and the connection settle, so that the workbench is drawn once. Once
 * it has drawn anything, it never goes back.
 */
export function useOpeningPage({ answered, failed, settling }: { answered: boolean; failed: boolean; settling: boolean }): boolean {
  const [opening, setOpening] = useState(true)
  const holding = answered && settling
  if (opening && !holding && (answered || failed)) setOpening(false)
  useLayoutEffect(() => {
    if (!opening || !holding) return undefined
    const limit = setTimeout(() => setOpening(false), OPENING_HOLD_MS)
    return () => clearTimeout(limit)
  }, [opening, holding])
  return opening
}
