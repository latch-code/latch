import { useEffect } from 'react'
import { registerAuthorityCleanup } from '../core/authorityRegistry.ts'

/** Long enough to reach a menu or the palette, short enough to still be what the person means. */
const KEPT_MS = 60_000

/**
 * The text last selected in a conversation and the messages it lies in. Opening a menu or the palette takes the
 * selection away, so it is kept for the action that follows.
 */
let selected: { text: string; ids: string[]; at: number } | null = null
export const forgetSelection = () => {
  selected = null
}
registerAuthorityCleanup(forgetSelection)

/** The document's listener is made here, in a scope that has no reference to the transcript. */
export function useTranscriptSelection(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    const read = () => {
      const selection = document.getSelection()
      const text = selection?.toString().trim()
      if (!selection || !text || selection.rangeCount === 0) return
      const within = (node: Node | null) => (node instanceof Element ? node : node?.parentElement)?.closest('.transcript [data-message-id]')
      const ids = [within(selection.anchorNode), within(selection.focusNode)].flatMap(row =>
        row ? [row.getAttribute('data-message-id')!] : [],
      )
      if (ids.length) selected = { text, ids, at: Date.now() }
    }
    document.addEventListener('selectionchange', read)
    return () => {
      document.removeEventListener('selectionchange', read)
      forgetSelection()
    }
  }, [enabled])
}

/** What was just selected, when it lies whole in the messages meant. */
export function recentSelection(holds: (messageId: string) => boolean): string | undefined {
  return selected && Date.now() - selected.at < KEPT_MS && selected.ids.every(holds) ? selected.text : undefined
}
