/**
 * Tracks when the right panel may automatically open to 浏览器 or 设备 as the Agent acts, without fighting a person who
 * deliberately closed or switched away from that surface during the same turn. Pure and per-browser-memory only.
 */
export type AutoPanelKey = 'browser' | 'device'

const MAX_KEYS = 64

export function isAutoPanelKey(key: string | undefined): key is AutoPanelKey {
  return key === 'browser' || key === 'device'
}

export class PanelAutoOpenGuard {
  /** `${sessionId}:${runId ?? 'idle'}` → panels the person explicitly closed or switched away from this turn. */
  private readonly dismissed = new Map<string, Set<AutoPanelKey>>()

  private slot(sessionId: string, runId?: string): string {
    return `${sessionId}:${runId ?? 'idle'}`
  }

  /** Marks `panel` as manually dismissed for the current turn of `sessionId`. */
  dismiss(sessionId: string | undefined, runId: string | undefined, panel: AutoPanelKey): void {
    if (!sessionId) return
    const key = this.slot(sessionId, runId)
    let set = this.dismissed.get(key)
    if (!set) {
      if (this.dismissed.size >= MAX_KEYS) {
        const oldest = this.dismissed.keys().next().value
        if (oldest !== undefined) this.dismissed.delete(oldest)
      }
      set = new Set()
      this.dismissed.set(key, set)
    }
    set.add(panel)
  }

  /** Clears a dismissal when the person opens `panel` themselves. */
  clear(sessionId: string | undefined, runId: string | undefined, panel: AutoPanelKey): void {
    if (!sessionId) return
    const key = this.slot(sessionId, runId)
    const set = this.dismissed.get(key)
    if (!set) return
    set.delete(panel)
    if (set.size === 0) this.dismissed.delete(key)
  }

  isDismissed(sessionId: string | undefined, runId: string | undefined, panel: AutoPanelKey): boolean {
    if (!sessionId) return false
    return this.dismissed.get(this.slot(sessionId, runId))?.has(panel) === true
  }

  /**
   * True only when the person is looking at `sessionId` in the session workbench, the panel is available, no modal
   * dialog is blocking interaction, and the person has not closed or switched away from `panel` during this turn.
   */
  canAutoOpen(input: {
    panel: AutoPanelKey
    sessionId: string
    viewingSessionId: string | undefined
    runId: string | undefined
    available: boolean
    workbenchActive: boolean
    hasModalDialog: boolean
  }): boolean {
    if (!input.available || !input.workbenchActive || input.hasModalDialog) return false
    if (!input.viewingSessionId || input.viewingSessionId !== input.sessionId) return false
    return !this.isDismissed(input.sessionId, input.runId, input.panel)
  }
}
