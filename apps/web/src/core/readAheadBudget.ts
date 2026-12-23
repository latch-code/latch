/**
 * A token budget: `capacity` at once, `perSecond` more as time passes. Taking more than is left takes nothing and
 * answers false.
 */
export function createBudget(capacity: number, perSecond: number) {
  let tokens = capacity
  let at: number | undefined
  return (cost: number, now = performance.now()): boolean => {
    if (at !== undefined) tokens = Math.min(capacity, tokens + (Math.max(0, now - at) / 1000) * perSecond)
    at = now
    if (tokens < cost) return false
    tokens -= cost
    return true
  }
}

/**
 * What reading a session ahead may ask of the Host's file routes beyond the session itself: its change records and
 * which of its paths are files. The Host counts those requests against the device (`RATE_LIMITS.files`: 60 at once and
 * 20 more a second) together with everything an opened session and its panels read, and a pointer passing down the
 * list rests on many rows. Reading ahead keeps to a third of that burst and half of that refill; one that finds the
 * budget spent is left out, and the session reads the same when it is opened.
 */
export const takeReadAhead = createBudget(20, 10)
