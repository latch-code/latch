export interface Sequenced<Value> {
  sequence: number
  value: Value
}
/** A bounded history per stream. Snapshot fallback is explicit and never masquerades as a replay. */
export class ResumeLog<Value> {
  private readonly history: Sequenced<Value>[] = []
  private readonly keys: (string | undefined)[] = []
  private sequence = 0
  private evictedThrough = 0
  private readonly sizes: number[] = []
  private bytes = 0
  private readonly limits?: { measure(value: Value): number; maxBytes: number }
  private readonly capacity: number
  readonly epoch: string
  constructor(epoch: string, capacity = 256, limits?: { measure(value: Value): number; maxBytes: number }) {
    if (!epoch || !Number.isInteger(capacity) || capacity < 1 || capacity > 4096) throw new RangeError('Invalid resume log')
    if (limits && (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 1 || limits.maxBytes > 16_777_216))
      throw new RangeError('Invalid resume byte budget')
    this.epoch = epoch
    this.capacity = capacity
    this.limits = limits
  }
  currentSequence(): number {
    return this.sequence
  }
  /**
   * Appends `value`. When `options.supersede` matches earlier entries carrying `options.key`, superseded duplicates are
   * reclaimed (either immediately when exceeding `keepKeyed`, or before evicting any unique entry under capacity/byte
   * pressure) without advancing `evictedThrough`, because the newer entry replaces them.
   */
  append(
    value: Value,
    options?: { key?: string; supersede?: string; keepKeyed?: { maxCount: number; maxBytes: number } },
  ): Sequenced<Value> {
    if (this.sequence >= Number.MAX_SAFE_INTEGER) throw new RangeError('Sequence exhausted')
    const size = this.limits?.measure(value) ?? 0
    if (!Number.isSafeInteger(size) || size < 0 || (this.limits && size > this.limits.maxBytes))
      throw new RangeError('Resume event too large')
    const removeAt = (index: number): void => {
      this.history.splice(index, 1)
      this.keys.splice(index, 1)
      this.bytes -= this.sizes.splice(index, 1)[0]!
    }
    if (options?.supersede !== undefined) {
      const target = options.supersede
      if (options.key === undefined || !options.keepKeyed) {
        for (let i = this.keys.length - 1; i >= 0; i--) {
          if (this.keys[i] === target) removeAt(i)
        }
      } else {
        const indices: number[] = []
        let keyBytes = size
        for (let i = 0; i < this.keys.length; i++) {
          if (this.keys[i] === target) {
            indices.push(i)
            keyBytes += this.sizes[i]!
          }
        }
        let dropCount = 0
        while (
          dropCount < indices.length
          && (indices.length - dropCount + 1 > options.keepKeyed.maxCount || keyBytes > options.keepKeyed.maxBytes)
        ) {
          const idx = indices[dropCount]! - dropCount
          keyBytes -= this.sizes[idx]!
          removeAt(idx)
          dropCount++
        }
      }
    }
    const event = { sequence: ++this.sequence, value }
    this.history.push(event)
    this.keys.push(options?.key)
    this.sizes.push(size)
    this.bytes += size
    while (this.history.length > this.capacity || (this.limits && this.bytes > this.limits.maxBytes)) {
      const duplicate = this.oldestDuplicateIndex()
      if (duplicate !== -1) {
        removeAt(duplicate)
        continue
      }
      const dropped = this.history.shift()!
      this.keys.shift()
      this.bytes -= this.sizes.shift()!
      this.evictedThrough = dropped.sequence
    }
    return event
  }
  private oldestDuplicateIndex(): number {
    const first = new Map<string, number>()
    for (let i = 0; i < this.keys.length; i++) {
      const key = this.keys[i]
      if (key === undefined) continue
      const earlier = first.get(key)
      if (earlier !== undefined) return earlier
      first.set(key, i)
    }
    return -1
  }
  resume(
    epoch: string,
    after: number,
    snapshot: () => Value,
  ): { kind: 'events'; epoch: string; events: Sequenced<Value>[] } | { kind: 'snapshot'; epoch: string; sequence: number; value: Value } {
    if (!Number.isSafeInteger(after) || after < 0) throw new RangeError('Invalid resume sequence')
    return epoch === this.epoch && after <= this.sequence && after >= this.evictedThrough
      ? { kind: 'events', epoch: this.epoch, events: this.history.filter(event => event.sequence > after) }
      : { kind: 'snapshot', epoch: this.epoch, sequence: this.sequence, value: snapshot() }
  }
}
export class PathGeneration {
  private race = 0
  private network = 0
  changeNetwork(): void {
    this.network++
    this.race++
  }
  begin(): { race: number; network: number } {
    return { race: ++this.race, network: this.network }
  }
  current(generation: { race: number; network: number }): boolean {
    return generation.race === this.race && generation.network === this.network
  }
}
