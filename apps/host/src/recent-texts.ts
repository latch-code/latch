/**
 * Text derived from immutable objects, by their identity, for the ones used lately. A session's rows are stored for as
 * long as the session is, so a `WeakMap` alone would in time hold a second copy of every session once read.
 * It holds at most `limit` UTF-16 units: two halves, the older of which is dropped whole when the newer one is full.
 */
export class RecentTexts {
  private readonly limit: number
  private newer = new WeakMap<object, string>()
  private older = new WeakMap<object, string>()
  private held = 0

  constructor(limit: number) {
    this.limit = limit
  }

  get(key: object): string | undefined {
    const known = this.newer.get(key)
    if (known !== undefined) return known
    const earlier = this.older.get(key)
    if (earlier !== undefined) this.set(key, earlier)
    return earlier
  }

  set(key: object, text: string): void {
    const half = this.limit / 2
    if (text.length > half) return
    if (this.held + text.length > half) {
      this.older = this.newer
      this.newer = new WeakMap()
      this.held = 0
    }
    this.newer.set(key, text)
    this.held += text.length
  }
}
