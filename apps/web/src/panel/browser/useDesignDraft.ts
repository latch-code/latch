import { useEffect, useRef, useState } from 'react'
import type { DraftStore } from '../../hooks/draftStore.ts'
import type { ShellBrowser } from '../../core/shell.ts'
import { matchedBrowserAnchors } from '../../composer/referenceExcerpts.ts'
import { useStableCallback } from '../../hooks/useStableCallback.ts'

export interface DesignAnchor {
  /** The exact, already redacted fenced excerpt. Only text that we actually inserted can become an atomic widget. */
  text: string
  label: string
  hasNote?: boolean
  tabId: string
  handle?: string
}

export function useDesignDraft(shell: ShellBrowser | null, store: DraftStore, sessionId: string | undefined) {
  const pending = useRef<DesignAnchor[]>([])
  const [anchors, setAnchors] = useState<DesignAnchor[]>([])
  const register = useStableCallback((next: DesignAnchor[]) => {
    pending.current = [...pending.current, ...next]
    setAnchors(pending.current)
  })
  useEffect(() => {
    const restore = (anchor: DesignAnchor) => {
      if (anchor.handle) void shell?.previewStyle?.(anchor.tabId, anchor.handle, {}).catch(() => {})
    }
    const off = store.subscribe(() => {
      if (!pending.current.length) return
      const stillPresent = new Set(matchedBrowserAnchors(store.get(), pending.current).map(item => item.anchor))
      const remaining = pending.current.filter(anchor => {
        if (stillPresent.has(anchor)) return true
        restore(anchor)
        return false
      })
      if (remaining.length !== pending.current.length) {
        pending.current = remaining
        setAnchors(remaining)
      }
    })
    return () => {
      off()
      if (pending.current.length) {
        pending.current.forEach(restore)
        pending.current = []
        setAnchors([])
      }
    }
  }, [shell, store, sessionId])
  return { anchors, register }
}
