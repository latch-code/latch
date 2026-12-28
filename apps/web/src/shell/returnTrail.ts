import type { ShellRoute } from './routes.ts'

/** A place a project page leads to. */
export type TrailStop = { kind: 'session' | 'room' | 'agent' | 'schedules'; id: string }
/** Where a way back leads. A project keeps the route object of its visit, which also names the place left on it. */
export type TrailOrigin = { kind: 'project'; id: string; route: ShellRoute } | TrailStop
/** The places passed since a project page was left, nearest last, and the place they lead back from. Memory only. */
export interface ReturnTrail {
  scope: string
  from: readonly TrailOrigin[]
  at: TrailStop
}

const same = (a: TrailOrigin, b: TrailOrigin) => a.kind === b.kind && a.id === b.id

/**
 * The trail after opening `at` from the project page `page`, else from the place `trail` stands at. A place reached
 * again ends the trail there, so going back never circles.
 */
export function extendTrail(
  trail: ReturnTrail | undefined,
  page: ShellRoute | undefined,
  at: TrailStop,
  scope: string,
): ReturnTrail | undefined {
  if (page?.projectId) return { scope, from: [{ kind: 'project', id: page.projectId, route: page }], at }
  if (!trail) return undefined
  const from = [...trail.from, trail.at]
  const seen = from.findIndex(stop => same(stop, at))
  return { scope, from: seen < 0 ? from : from.slice(0, seen), at }
}

/**
 * The place the page in front offers a way back to. A phone's back control leads through every place that still exists.
 * A wider window offers one only over a session that the project page itself opened: 后退 in its title bar does the rest.
 */
export function offeredOrigin(
  trail: ReturnTrail | undefined,
  phone: boolean,
  exists: (origin: TrailOrigin) => boolean,
): TrailOrigin | undefined {
  if (phone) return trail?.from.findLast(exists)
  const opener = trail?.at.kind === 'session' ? trail.from.at(-1) : undefined
  return opener?.kind === 'project' && exists(opener) ? opener : undefined
}

/** What is left of the trail once the person is back at `origin`. */
export function trailAt(trail: ReturnTrail, origin: TrailOrigin): ReturnTrail | undefined {
  const from = trail.from.slice(0, trail.from.indexOf(origin))
  return origin.kind === 'project' || !from.length ? undefined : { scope: trail.scope, from, at: origin }
}
