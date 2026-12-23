import { useEffect, useRef, useState } from 'react'

/** How long a connection problem lasts before the page says so: a reconnect within it goes unseen. */
export const GRACE_DELAY_MS = 1_000
/** Once said, it stays at least this long, so a problem that ends just after it shows does not flicker. */
export const GRACE_MIN_MS = 1_500

interface GraceOptions {
  delayMs?: number
  minMs?: number
  now?: () => number
  setTimer?: (run: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}

/**
 * Whether a passing condition is shown: only once it has held for `delayMs` (at once when `urgent`), and then for at
 * least `minMs` after it was first shown. One timer at a time; `dispose` stops it.
 */
export class Grace {
  private shown: boolean
  private shownAt = 0
  private activeSince: number | null = null
  private timer: unknown
  private delayMs: number
  private readonly minMs: number
  private readonly now: () => number
  private readonly setTimer: (run: () => void, ms: number) => unknown
  private readonly clearTimer: (timer: unknown) => void

  constructor(
    private readonly changed: (shown: boolean) => void,
    initial = false,
    options: GraceOptions = {},
  ) {
    this.delayMs = options.delayMs ?? GRACE_DELAY_MS
    this.minMs = options.minMs ?? GRACE_MIN_MS
    this.now = options.now ?? (() => Date.now())
    this.setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms))
    this.clearTimer = options.clearTimer ?? (timer => clearTimeout(timer as ReturnType<typeof setTimeout>))
    this.shown = initial
    if (initial) {
      const time = this.now()
      this.shownAt = time
      this.activeSince = time
    }
  }

  get value(): boolean {
    return this.shown
  }

  set(active: boolean, urgent = false, delayMs?: number): void {
    if (delayMs !== undefined) this.delayMs = delayMs
    this.stop()
    if (active) {
      this.activeSince ??= this.now()
      if (this.shown) return
      const remaining = this.activeSince + this.delayMs - this.now()
      if (urgent || remaining <= 0) this.show(true)
      else this.timer = this.setTimer(() => this.show(true), remaining)
      return
    }
    this.activeSince = null
    if (!this.shown) return
    const left = this.shownAt + this.minMs - this.now()
    if (left <= 0) this.show(false)
    else this.timer = this.setTimer(() => this.show(false), left)
  }

  dispose(): void {
    this.stop()
  }

  private stop(): void {
    if (this.timer === undefined) return
    this.clearTimer(this.timer)
    this.timer = undefined
  }

  private show(shown: boolean): void {
    this.timer = undefined
    if (shown === this.shown) return
    this.shown = shown
    if (shown) this.shownAt = this.now()
    this.changed(shown)
  }
}

/**
 * `active`, as the page shows it (`Grace`): a short-lived condition is never drawn, and one that is drawn does not
 * flicker away. `urgent` shows it at once, for what the page knows will not pass by itself in a moment.
 */
export function useGrace(active: boolean, urgent = false, delayMs = GRACE_DELAY_MS): boolean {
  const [shown, setShown] = useState(active && urgent)
  const grace = useRef<Grace | null>(null)
  grace.current ??= new Grace(setShown, active && urgent, { delayMs })
  useEffect(() => {
    grace.current?.set(active, urgent, delayMs)
  }, [active, urgent, delayMs])
  useEffect(() => () => grace.current?.dispose(), [])
  return shown
}

/** `value` while `hold` is true; while it is false, the last value it had then. */
export function useLatched<T>(value: T, hold: boolean): T {
  const kept = useRef(value)
  if (hold) kept.current = value
  return kept.current
}
