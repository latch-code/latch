import { hex } from '@latch-code/link-wire'
import type { RelayStateStore } from '@latch-code/relay-core'
import type { EdgeSql } from './platform.ts'

/** DENY tags per route and pass day, in the object's SQLite storage; the relay core bounds their number. */
export class EdgeDenials {
  private readonly sql: EdgeSql
  constructor(sql: EdgeSql) {
    this.sql = sql
    sql.exec(
      'CREATE TABLE IF NOT EXISTS deny (route TEXT NOT NULL, day INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (route, day, tag))',
    )
  }
  get(route: Uint8Array, day: number, limit: number): Uint8Array[] {
    const rows = this.sql.exec('SELECT tag FROM deny WHERE route = ? AND day = ? LIMIT ?', hex(route), day, limit + 1).toArray()
    if (rows.length > limit) throw new Error('Denial capacity exceeded')
    return rows.map(row => {
      const text = String(row.tag)
      if (!/^[a-f0-9]{32}$/u.test(text)) throw new Error('Invalid denial state')
      return Uint8Array.from(text.match(/../gu)!, byte => Number.parseInt(byte, 16))
    })
  }
  add(route: Uint8Array, day: number, tags: readonly Uint8Array[]): Promise<number> {
    const key = hex(route)
    for (const tag of tags) this.sql.exec('INSERT OR IGNORE INTO deny (route, day, tag) VALUES (?, ?, ?)', key, day, hex(tag))
    return Promise.resolve(
      Number(this.sql.exec('SELECT COUNT(*) AS count FROM deny WHERE route = ? AND day = ?', key, day).toArray()[0]?.count),
    )
  }
  /** Passes end 15 minutes into the next day; a denial is useless after that. */
  sweep(today: number): void {
    this.sql.exec('DELETE FROM deny WHERE day < ?', today - 1)
  }
}

/**
 * Durable replay nonces and daily pass holders stored in Durable Object SQLite so WebSocket hibernation preserves
 * anti-replay and per-route daily holder caps across object sleep/wake cycles.
 */
export class EdgeStateStore implements RelayStateStore {
  private readonly sql: EdgeSql
  private cachedNextExpiry: number | null | undefined = undefined
  constructor(sql: EdgeSql) {
    this.sql = sql
    sql.exec('CREATE TABLE IF NOT EXISTS replay (nonce TEXT NOT NULL PRIMARY KEY, expires INTEGER NOT NULL)')
    sql.exec('CREATE INDEX IF NOT EXISTS replay_expires ON replay (expires)')
    sql.exec('CREATE TABLE IF NOT EXISTS holders (holder_key TEXT NOT NULL PRIMARY KEY, day INTEGER NOT NULL, route_day TEXT NOT NULL)')
    sql.exec('CREATE INDEX IF NOT EXISTS holders_route_day ON holders (route_day)')
  }
  hasReplay(nonce: string, now: number): boolean {
    return this.sql.exec('SELECT 1 FROM replay WHERE nonce = ? AND expires >= ? LIMIT 1', nonce, now).toArray().length > 0
  }
  addReplay(nonce: string, expires: number): void {
    this.sql.exec('INSERT OR REPLACE INTO replay (nonce, expires) VALUES (?, ?)', nonce, expires)
    if (this.cachedNextExpiry === null || (this.cachedNextExpiry !== undefined && expires < this.cachedNextExpiry)) {
      this.cachedNextExpiry = expires
    }
  }
  hasHolder(holderKey: string): boolean {
    return this.sql.exec('SELECT 1 FROM holders WHERE holder_key = ? LIMIT 1', holderKey).toArray().length > 0
  }
  addHolder(holderKey: string, day: number, routeDay: string): void {
    this.sql.exec('INSERT OR IGNORE INTO holders (holder_key, day, route_day) VALUES (?, ?, ?)', holderKey, day, routeDay)
  }
  countRouteHolders(routeDay: string): number {
    return Number(this.sql.exec('SELECT COUNT(*) AS count FROM holders WHERE route_day = ?', routeDay).toArray()[0]?.count ?? 0)
  }
  nextExpiry(_now: number): number | null {
    if (this.cachedNextExpiry !== undefined) return this.cachedNextExpiry
    const value = this.sql.exec('SELECT MIN(expires) AS next FROM replay').toArray()[0]?.next
    this.cachedNextExpiry = typeof value === 'number' && Number.isFinite(value) ? value : null
    return this.cachedNextExpiry
  }
  sweep(now: number, today: number): void {
    this.sql.exec('DELETE FROM replay WHERE expires < ?', now)
    this.sql.exec('DELETE FROM holders WHERE day < ?', today - 1)
    this.cachedNextExpiry = undefined
  }
}
