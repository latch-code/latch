import { describe, expect, it } from 'vitest'
import type { ProjectCards } from '../src/shell/projectCards.ts'
import { keptPlace, type ProjectPlace } from '../src/shell/projectPlace.ts'
import { extendTrail, offeredOrigin, trailAt, type ReturnTrail, type TrailOrigin } from '../src/shell/returnTrail.ts'
import type { ShellRoute } from '../src/shell/routes.ts'

const page: ShellRoute = { entry: 'sessions', start: true, projectId: 'web' }
const scope = 'mac'
const all = () => true
/** A phone's back control follows every stop. */
const nearestOrigin = (trail: ReturnTrail | undefined, exists: (origin: TrailOrigin) => boolean) => offeredOrigin(trail, true, exists)

describe('the way back from a project page', () => {
  it('leads through each place, nearest first, to the visit that was left', () => {
    const room = extendTrail(undefined, page, { kind: 'room', id: 'r1' }, scope)!
    expect(nearestOrigin(room, all)).toEqual({ kind: 'project', id: 'web', route: page })
    const session = extendTrail(room, undefined, { kind: 'session', id: 's1' }, scope)!
    const nearest = nearestOrigin(session, all)!
    expect(nearest).toEqual({ kind: 'room', id: 'r1' })
    const back = trailAt(session, nearest)!
    expect(back).toEqual(room)
    const project = nearestOrigin(back, all)
    expect(project?.kind === 'project' && project.route).toBe(page)
    expect(trailAt(back, project!)).toBeUndefined()
  })

  it('starts only at a project page, and anew at each one', () => {
    expect(extendTrail(undefined, undefined, { kind: 'session', id: 's1' }, scope)).toBeUndefined()
    expect(extendTrail(undefined, { entry: 'sessions', start: true }, { kind: 'session', id: 's1' }, scope)).toBeUndefined()
    const old = extendTrail(undefined, page, { kind: 'room', id: 'r1' }, scope)
    const next: ShellRoute = { ...page, projectId: 'docs' }
    expect(extendTrail(old, next, { kind: 'session', id: 's1' }, scope)?.from).toEqual([{ kind: 'project', id: 'docs', route: next }])
  })

  it('ends at a place reached again and passes one that is gone', () => {
    const room = extendTrail(undefined, page, { kind: 'room', id: 'r1' }, scope)
    const session = extendTrail(room, undefined, { kind: 'session', id: 's1' }, scope)
    expect(extendTrail(session, undefined, { kind: 'room', id: 'r1' }, scope)).toEqual(room)
    expect(extendTrail(room, undefined, { kind: 'room', id: 'r1' }, scope)).toEqual(room)
    const withoutRoom = (origin: TrailOrigin) => origin.kind !== 'room'
    expect(nearestOrigin(session, withoutRoom)?.kind).toBe('project')
    expect(nearestOrigin(session, () => false)).toBeUndefined()
  })

  it('stands over a wide window’s page only for a session the project page itself opened', () => {
    const wide = (trail: ReturnTrail | undefined, exists: (origin: TrailOrigin) => boolean = all) => offeredOrigin(trail, false, exists)
    expect(wide(extendTrail(undefined, page, { kind: 'session', id: 's1' }, scope))).toEqual({ kind: 'project', id: 'web', route: page })
    expect(wide(extendTrail(undefined, page, { kind: 'session', id: 's1' }, scope), () => false)).toBeUndefined()
    for (const at of [
      { kind: 'room', id: 'r1' },
      { kind: 'agent', id: 'a1' },
      { kind: 'schedules', id: '' },
    ] as const) {
      const led = extendTrail(undefined, page, at, scope)
      expect(wide(led)).toBeUndefined()
      // Nor over a session opened from there, even once that place is gone.
      const session = extendTrail(led, undefined, { kind: 'session', id: 's1' }, scope)
      expect(wide(session)).toBeUndefined()
      expect(wide(session, origin => origin.kind === 'project')).toBeUndefined()
    }
  })
})

describe('the place kept for a project page', () => {
  const place: ProjectPlace = {
    authority: scope,
    tab: 'changes',
    filter: { query: '支付' },
    focus: { id: 's1', surface: 'diff' },
    revealed: true,
    settings: undefined,
    history: undefined,
    lastVisit: 7,
    ledger: undefined,
    top: 120,
    list: { groups: new Map([['running', { closed: true, limit: 48 }]]), under: 40 },
  }
  const holding = (...ids: string[]) => ({ byId: new Map(ids.map(id => [id, {}])) as unknown as ProjectCards['byId'] })

  it('comes back whole, with folds the page can change on its own', () => {
    const kept = keptPlace(place, scope, holding('s1'))!
    expect(kept).toEqual(place)
    kept.list.groups.clear()
    expect(place.list.groups.size).toBe(1)
  })

  it('is the normal place once its task is gone, and none under other permissions', () => {
    expect(keptPlace(place, scope, holding())).toMatchObject({ tab: 'tasks', filter: {}, focus: undefined, revealed: false, top: 0 })
    expect(keptPlace(place, 'other', holding('s1'))).toBeUndefined()
    expect(keptPlace(undefined, scope, holding())).toBeUndefined()
  })
})
