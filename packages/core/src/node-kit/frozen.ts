import { setImmediate as nextTurn } from 'node:timers/promises'
import { blockingSection } from './blocking.ts'

/**
 * Session rows are immutable where they are stored and copied to be edited, so a snapshot of a session is an array of the
 * same objects. The arrays frozen here are remembered as immutable throughout: a reader need not walk a session's rows to
 * know that none of them can change.
 */
const FROZEN_ROWS = new WeakSet<object>()

/**
 * Freezes plain data all the way down. A value that is already frozen counts as frozen throughout, so freezing a row again
 * costs nothing: freeze stored data only through here.
 */
export function deepFreeze<T>(root: T): T {
  const stack: unknown[] = [root]
  while (stack.length > 0) {
    const value = stack.pop()
    if (typeof value !== 'object' || value === null || Object.isFrozen(value)) continue
    Object.freeze(value)
    for (const child of Array.isArray(value) ? value : Object.values(value))
      if (typeof child === 'object' && child !== null && !Object.isFrozen(child)) stack.push(child)
  }
  return root
}

/**
 * An immutable array of these rows, each frozen throughout; the rows are not copied. `earlier` is what this returned for
 * them before: a row still at its place there needs no look, and the array itself comes back when no row differs.
 */
export function frozenRows<T extends object>(rows: readonly T[], earlier?: readonly T[]): readonly T[] {
  if (FROZEN_ROWS.has(rows)) return rows
  const known = earlier && FROZEN_ROWS.has(earlier) ? earlier : undefined
  let same = known?.length === rows.length
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!
    if (known && row === known[index]) continue
    same = false
    if (!Object.isFrozen(row)) deepFreeze(row)
  }
  if (known && same) return known
  const frozen = Object.freeze(rows.slice())
  FROZEN_ROWS.add(frozen)
  return frozen
}

/** Whether `frozenRows` made this array, so that neither it nor anything in it can change. */
export function isFrozenRows(value: object): boolean {
  return FROZEN_ROWS.has(value)
}

/** Names a row that is frozen throughout: two rows of the same name say the same. */
export type RowName = number | string
const ROW_NAMES = new WeakMap<object, RowName>()
let lastName = 0

/**
 * The row's name, which outlives it: whoever compares rows later keeps the name and not the row, and a session read back
 * from disk gives its rows the names they had (`nameRow`), so that none of them looks changed.
 */
export function rowName(row: object): RowName {
  let name = ROW_NAMES.get(row)
  if (name === undefined) ROW_NAMES.set(row, (name = ++lastName))
  return name
}

/** Gives a row that says the same as one named before that name. */
export function nameRow(row: object, name: RowName): void {
  ROW_NAMES.set(row, name)
}

/**
 * Freezes the rows of sessions just loaded, before anyone can read them, so the first read of a long session does not pay
 * for all of it. In slices: a Host that is starting answers its first requests in between.
 */
export async function freezeLoadedRows(sessions: Iterable<{ messages: readonly object[] }>): Promise<void> {
  let from = performance.now()
  let done = blockingSection('store.load.freeze')
  let rows = 0
  for (const { messages } of sessions)
    for (const row of messages) {
      deepFreeze(row)
      if (++rows % 64 !== 0 || performance.now() - from < 10) continue
      done(rows)
      await nextTurn()
      from = performance.now()
      done = blockingSection('store.load.freeze')
      rows = 0
    }
  done(rows)
}

/** Rows kept as last read, over all sessions. They are the stored rows, so each weighs a pointer: 8 MB in all. */
const SNAPSHOT_ROWS = 1_000_000

/** What a driver last showed of its sessions, the least recently read dropped once they hold more than `limit` rows. */
export class RowSnapshots<T extends { rows: readonly object[] }> {
  private readonly entries = new Map<string, T>()
  private readonly limit: number
  private held = 0

  constructor(limit = SNAPSHOT_ROWS) {
    this.limit = limit
  }

  get(sessionId: string): T | undefined {
    return this.entries.get(sessionId)
  }

  set(sessionId: string, snapshot: T): void {
    this.delete(sessionId)
    this.entries.set(sessionId, snapshot)
    this.held += snapshot.rows.length
    for (const oldest of this.entries.keys()) {
      if (this.held <= this.limit || oldest === sessionId) return
      this.delete(oldest)
    }
  }

  delete(sessionId: string): void {
    this.held -= this.entries.get(sessionId)?.rows.length ?? 0
    this.entries.delete(sessionId)
  }

  clear(): void {
    this.entries.clear()
    this.held = 0
  }

  sessions(): Iterable<string> {
    return this.entries.keys()
  }
}
