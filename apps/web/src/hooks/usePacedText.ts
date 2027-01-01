import { useContext, useEffect, useLayoutEffect, useState } from 'react'
import { LiveChanges, motionAllowed, useLiveMount, watchMotion } from '@latch-code/ui'
import { CATCH_UP_CHARS, FenceTracker, paintPause, revealCut, revealRate, revealStep } from '../core/pacedText.ts'

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

/**
 * The part of a reply's text to draw now. While the reply is live, text that just arrived shows at an even pace over
 * about 180 ms instead of in jumps, from one animation-frame timer and with no element per character, and a paint that
 * was expensive is followed by a longer pause (`paintPause`). Far behind or with reduced motion all of it shows at the
 * next paint; on a hidden page or once the reply is no longer live it is drawn in the same render that received it. So
 * is text the page did not see arrive (`LiveChanges`): what a session already held when it was opened, and what a
 * resynchronization caught up on. What is drawn only ever grows. Display only: the message, what is copied, and the
 * settled render are the text itself.
 */
export function usePacedText(text: string, live: boolean): string {
  const epoch = useContext(LiveChanges)
  const liveMount = useLiveMount()
  // One mutable record for the timer and the render. `shown` moves every frame; a paint takes it over as `released`.
  const [pace] = useState(() => ({
    shown: text.length,
    released: text.length,
    target: text.length,
    drawn: text.length,
    rate: 0,
    frame: 0,
    at: 0,
    paintStart: 0,
    paintEnd: -Infinity,
    cost: 0,
    epoch,
    first: true,
  }))
  // Text that grew across a change of epoch was not seen arriving: it is drawn whole, as on a first load.
  const growing = live && epoch !== null && pace.epoch === epoch && !hidden()
  const even = growing && motionAllowed()
  if (pace.first) {
    pace.first = false
    // A reply's first words are paced like the rest, when the reply began under the reader's eyes.
    if (even && liveMount && text.length <= CATCH_UP_CHARS) pace.shown = pace.released = pace.drawn = 0
  }
  const [, redraw] = useState(0)
  const [fence] = useState(() => new FenceTracker())

  useEffect(() => {
    pace.epoch = epoch
    pace.target = text.length
    const rate = even ? revealRate(pace.shown, pace.target) : undefined
    if (rate === undefined) pace.shown = pace.target
    else pace.rate = rate
    if (!growing || pace.released >= pace.target) {
      cancelAnimationFrame(pace.frame)
      pace.frame = 0
      pace.released = pace.target
      return
    }
    if (pace.frame !== 0) return
    pace.at = performance.now()
    const tick = (now: number) => {
      pace.shown = hidden() ? pace.target : revealStep(pace.shown, pace.target, pace.rate, now - pace.at)
      pace.at = now
      if (now - pace.paintEnd >= paintPause(pace.cost)) {
        pace.released = pace.shown
        redraw(count => count + 1)
      }
      pace.frame = pace.released < pace.target ? requestAnimationFrame(tick) : 0
    }
    pace.frame = requestAnimationFrame(tick)
  }, [text, growing, even, pace, epoch])

  useEffect(() => {
    if (!live) return
    // Reveal the rest when the page stops pacing, including when the preference changes mid-reply.
    const caughtUp = () => {
      if ((motionAllowed() && !hidden()) || pace.released >= pace.target) return
      pace.shown = pace.released = pace.target
      redraw(count => count + 1)
    }
    document.addEventListener('visibilitychange', caughtUp)
    const unwatch = watchMotion(caughtUp)
    return () => {
      unwatch()
      document.removeEventListener('visibilitychange', caughtUp)
      cancelAnimationFrame(pace.frame)
      pace.frame = 0
    }
  }, [live, pace])

  // Never less than was already drawn: text shown whole stays, also where a code line would otherwise wait for its end.
  const cut =
    !growing || pace.released >= text.length
      ? text.length
      : Math.max(revealCut(text, pace.released, fence), Math.min(pace.drawn, text.length))
  // Only a render that draws more is a paint; the others around it cost next to nothing.
  if (cut > pace.drawn) pace.paintStart = performance.now()
  pace.drawn = cut
  useLayoutEffect(() => {
    if (!pace.paintStart) return
    pace.paintEnd = performance.now()
    pace.cost = pace.paintEnd - pace.paintStart
    pace.paintStart = 0
  })
  return cut >= text.length ? text : text.slice(0, cut)
}
