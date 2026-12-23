type Listener = (sessionId?: string) => void

/** Subscribers read the latest state. A burst from one stream read needs its first and last notice only. */
export class SessionNotifications {
  private readonly listeners = new Set<Listener>()
  private readonly pending = new Map<string, { more: boolean; handle: NodeJS.Immediate }>()

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
      if (!this.listeners.size) this.clear()
    }
  }

  stream(sessionId: string): void {
    if (!this.listeners.size) return
    const earlier = this.pending.get(sessionId)
    if (earlier) {
      earlier.more = true
      return
    }
    const handle = setImmediate(() => {
      const entry = this.pending.get(sessionId)
      this.pending.delete(sessionId)
      if (entry?.more) this.publish(sessionId)
    }).unref()
    this.pending.set(sessionId, { more: false, handle })
    this.publish(sessionId)
  }

  /** An approval, tool, settlement or other immediate change already covers all preceding chunks. */
  notify(sessionId?: string): void {
    if (sessionId !== undefined) {
      const entry = this.pending.get(sessionId)
      if (entry) {
        clearImmediate(entry.handle)
        this.pending.delete(sessionId)
      }
    }
    this.publish(sessionId)
  }

  clear(): void {
    for (const entry of this.pending.values()) clearImmediate(entry.handle)
    this.pending.clear()
    this.listeners.clear()
  }

  private publish(sessionId?: string): void {
    for (const listener of this.listeners) {
      try {
        listener(sessionId)
      } catch {
        /* One subscriber cannot block execution or other subscribers. */
      }
    }
  }
}
