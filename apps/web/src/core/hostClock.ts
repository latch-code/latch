import { useEffect, useState, useSyncExternalStore } from 'react'
import type { HostSource } from './hostEvents.ts'
import { useApi } from './hostScope.tsx'

/**
 * Each Host's clock as this page sees it. Live times (how long a run or a tool has been going) are measured against the
 * Host's own record of when it began, so they read the same on every device even when a phone's clock is off: each
 * snapshot and streamed state carries the Host's time, and the page keeps the offset between that and its own clock.
 * A change of the offset under a second is noise from the network and is ignored. An older Host sends no time; the
 * offset then stays zero. A computer whose clock is off shifts its own times only.
 */
const offsets = new Map<string, number>()

/** Observes the time `host` stated just now. */
export function observeHostTime(host: HostSource, hostTime: string | undefined, received: number = Date.now()): void {
  if (typeof hostTime !== 'string') return
  const at = Date.parse(hostTime)
  if (!Number.isFinite(at)) return
  const next = at - received
  if (Math.abs(next - (offsets.get(host.scope) ?? 0)) >= 1000) offsets.set(host.scope, next)
}

/** Now, on that Host's clock, in milliseconds. */
export const hostNow = (host: HostSource): number => Date.now() + (offsets.get(host.scope) ?? 0)

/** Now, on the clock of the Host of this place in the tree, as this render reads it. */
export const useHostNow = (): number => hostNow(useApi())

/** For tests: forgets the observed offsets. */
export function resetHostClock(): void {
  offsets.clear()
}

/** Milliseconds since the epoch of an ISO time a Host recorded, or undefined when it is absent or malformed. */
export function parseTime(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const at = Date.parse(value)
  return Number.isFinite(at) ? at : undefined
}

/** A non-negative number of milliseconds a Host recorded, or undefined. */
export function parseDuration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

type Listener = () => void
const seconds = new Set<Listener>()
const minutes = new Set<Listener>()
let secondTimer: ReturnType<typeof setInterval> | undefined
let minuteTimer: ReturnType<typeof setTimeout> | undefined

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

function armSeconds(): void {
  if (secondTimer !== undefined || seconds.size === 0 || hidden()) return
  secondTimer = setInterval(() => {
    for (const listener of seconds) listener()
  }, 1000)
}
function disarmSeconds(): void {
  clearInterval(secondTimer)
  secondTimer = undefined
}
/** The next whole minute of the wall clock: labels such as 14:32 or 今天 change there. */
let minuteNow = Date.now()
function armMinutes(): void {
  if (minuteTimer !== undefined || minutes.size === 0 || hidden()) return
  minuteTimer = setTimeout(
    () => {
      minuteTimer = undefined
      minuteNow = Date.now()
      for (const listener of minutes) listener()
      armMinutes()
    },
    60_000 - (Date.now() % 60_000) + 50,
  )
}
function disarmMinutes(): void {
  clearTimeout(minuteTimer)
  minuteTimer = undefined
}

if (typeof document !== 'undefined') {
  // A hidden page ticks for nobody; it catches up when it shows again.
  document.addEventListener('visibilitychange', () => {
    if (hidden()) {
      disarmSeconds()
      disarmMinutes()
      return
    }
    minuteNow = Date.now()
    for (const listener of [...seconds, ...minutes]) listener()
    armSeconds()
    armMinutes()
  })
}

function subscribeMinuteClock(listener: () => void): () => void {
  if (minutes.size === 0) minuteNow = Date.now()
  minutes.add(listener)
  armMinutes()
  return () => {
    minutes.delete(listener)
    if (minutes.size === 0) disarmMinutes()
  }
}

const getMinuteSnapshot = () => minuteNow

/** A time label only redraws when its visible text or local calendar day changes. */
export function useMinuteValue<T extends string | number>(select: (now: number) => T): T {
  const read = () => select(minuteNow)
  return useSyncExternalStore(subscribeMinuteClock, read, read)
}

/**
 * Shared minute-resolution clock via useSyncExternalStore. Subscribing in leaf time displays keeps
 * root shells free of 60-second tree-wide re-renders, and pauses automatically while the tab is hidden.
 */
export function useMinuteClock(): number {
  return useSyncExternalStore(subscribeMinuteClock, getMinuteSnapshot, getMinuteSnapshot)
}

/**
 * One shared ticker for the page: `second` re-renders the caller every second (live counters), `minute` at every
 * whole minute (dates and times of day, which roll over at midnight). Only the leaf that shows the value subscribes,
 * and it stops while the page is hidden. Returns the page's clock at the last tick.
 */
export function useTicker(rate: 'second' | 'minute' | false): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (rate === false) return undefined
    const set = rate === 'second' ? seconds : minutes
    const listener = () => {
      setNow(Date.now())
    }
    set.add(listener)
    if (rate === 'second') armSeconds()
    else armMinutes()
    // Back on stage, or live again: what was read before may be long past.
    const step = rate === 'second' ? 1000 : 60_000
    setNow(read => (Math.floor(read / step) === Math.floor(Date.now() / step) ? read : Date.now()))
    return () => {
      set.delete(listener)
      if (seconds.size === 0) disarmSeconds()
      if (minutes.size === 0) disarmMinutes()
    }
  }, [rate])
  return now
}
