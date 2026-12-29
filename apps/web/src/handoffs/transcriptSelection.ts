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

const elementOf = (node: Node) => (node instanceof Element ? node : node.parentElement)
const rowOf = (node: Node) => elementOf(node)?.closest('.transcript [data-message-id]') ?? undefined

/** Whether a selection that starts in this message takes nothing past it: a third press ends at the start of what follows. */
function endsIn(row: Element, range: Range): boolean {
  const within = range.cloneRange()
  within.setEndAfter(row)
  return within.toString().trim() === range.toString().trim()
}

/** Remembers what is selected now. Both ends have to be in the messages, with no security surface in between. */
function read(): void {
  const selection = document.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return
  const range = selection.getRangeAt(0)
  const first = rowOf(range.startContainer)
  const end = rowOf(range.endContainer)
  // Something else is selected: the words in the palette, or in the input.
  if (!first && !end) return
  selected = null
  const last = end ?? (first && endsIn(first, range) ? first : undefined)
  if (!first || !last) return
  const around = elementOf(range.commonAncestorContainer)
  if (!around || around.closest('[data-secure]')) return
  for (const secure of around.querySelectorAll('[data-secure]')) if (range.intersectsNode(secure)) return
  const text = selection.toString().trim()
  if (text) selected = { text, ids: [first, last].map(row => row.getAttribute('data-message-id')!), at: Date.now() }
}

/** What stands in the conversation and acts by itself, as a message's own buttons and menus do. */
const CONTROL = 'button, a[href], summary, input, textarea, select, [contenteditable="true"], [role="button"], [popover], dialog'
const inText = (target: EventTarget | null) => target instanceof Element && !!target.closest('.transcript') && !target.closest(CONTROL)

const CARET_KEY = /^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/u
const movesSelection = ({ key, altKey, ctrlKey, metaKey }: KeyboardEvent) =>
  altKey ? false : ctrlKey || metaKey ? key.toLowerCase() === 'a' : CARET_KEY.test(key)

/**
 * Keeps `selected` true to what the person does. A press or a caret key in the text itself is theirs: it starts another
 * selection or clears this one, so what was kept goes, and a selection that outlives it (a scroll by touch, a right click)
 * is read again when they turn to something else. Whatever they press elsewhere is read just before it acts, so the menu or
 * the palette it opens takes nothing away. The listeners are made here, in a scope that has no reference to the transcript.
 */
export function useTranscriptSelection(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    const listeners = new AbortController()
    const events = { capture: true, passive: true, signal: listeners.signal }
    document.addEventListener('selectionchange', read, events)
    document.addEventListener('pointerdown', event => (inText(event.target) ? forgetSelection() : read()), events)
    document.addEventListener('keydown', event => (inText(event.target) && movesSelection(event) ? forgetSelection() : read()), events)
    return () => {
      listeners.abort()
      forgetSelection()
    }
  }, [enabled])
}

/** What was just selected, when it lies whole in the messages meant. */
export function recentSelection(holds: (messageId: string) => boolean): string | undefined {
  read()
  return selected && Date.now() - selected.at < KEPT_MS && selected.ids.every(holds) ? selected.text : undefined
}
