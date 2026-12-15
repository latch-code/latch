import { StateEffect, StateField } from '@codemirror/state'
import { isolateHistory } from '@codemirror/commands'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'
import { codeContextStart, escapeSecurityText } from '@latch-code/protocol'
import { conversationToken, dropPosition, insertReference } from '../conversation/conversationDraft.ts'
import { referenceExcerptField } from './referenceExcerptDecorations.tsx'
import { terminalExcerptField } from './terminalExcerptDecorations.tsx'
import type { PromptInput } from './PromptEditor.tsx'

class PendingReference extends WidgetType {
  constructor(readonly title: string) {
    super()
  }
  toDOM() {
    const chip = document.createElement('span')
    chip.className = 'prompt-chip'
    chip.dataset.kind = 'conversation'
    chip.setAttribute('aria-busy', 'true')
    const label = document.createElement('span')
    label.className = 'prompt-chip-label'
    label.textContent = escapeSecurityText(this.title) + '…'
    chip.append(label)
    return chip
  }
}

interface Slot {
  key: PendingReference
  from: number
  to: number
}
const reserve = StateEffect.define<Slot>()
const release = StateEffect.define<PendingReference>()

/** A pending grant is a decoration only. Neither draft saves, copies nor undo can capture a speculative grant ID. */
export const pendingReferences = StateField.define<readonly Slot[]>({
  create: () => [],
  update(slots, tr) {
    let next = slots
    if (slots.length && tr.docChanged) {
      const resolved = tr.effects.find(effect => effect.is(release))
      const settledAt = resolved ? slots.findIndex(slot => slot.key === resolved.value) : -1
      next = slots.flatMap((slot, index) => {
        const { from, to, key } = slot
        if (tr.changes.touchesRange(from, to) === 'cover') return []
        // Typing continues after a pending reference. Two drops at the same caret settle in drop order.
        const left = tr.changes.mapPos(from, from === to && (settledAt < 0 || index < settledAt) ? -1 : 1)
        const right = from === to ? left : tr.changes.mapPos(to, -1)
        if (left > right || tr.newDoc.sliceString(left, right) !== tr.startState.doc.sliceString(from, to)) return []
        return [{ key, from: left, to: right }]
      })
    }
    for (const effect of tr.effects) {
      if (effect.is(reserve)) next = [...next, effect.value]
      if (effect.is(release)) next = next.filter(slot => slot.key !== effect.value)
    }
    return next
  },
  provide: field =>
    EditorView.decorations.from(field, slots =>
      Decoration.set(
        slots.map(({ key, from, to }) =>
          (from === to ? Decoration.widget({ widget: key, side: -1 }) : Decoration.replace({ widget: key })).range(from, to),
        ),
        true,
      ),
    ),
})

function inExcerpt(editor: EditorView, pos: number) {
  const protectedRange = (item: { from: number; to: number }) => item.from <= pos && pos <= item.to
  return (
    editor.state.field(referenceExcerptField).literal.some(protectedRange)
    || editor.state.field(terminalExcerptField).excerpts.some(protectedRange)
  )
}

export function reserveReference(input: PromptInput, title: string, start?: number, end?: number) {
  const editor = EditorView.findFromDOM(input.element)
  if (!editor || input.disabled || input.composing) return
  const text = input.value
  let from = start ?? dropPosition(text, input.selectionEnd)
  if (start === undefined && inExcerpt(editor, from)) from = 0
  const to = end ?? from
  const boundary = codeContextStart(text) ?? text.length
  if (to > boundary || editor.state.field(pendingReferences).some(item => item.from < to && from < item.to)) return
  const key = new PendingReference(title)
  editor.dispatch({ effects: reserve.of({ key, from, to }) })
  input.focus({ preventScroll: true })
  return (reference?: string, beforeInsert?: (id: string) => void) => {
    if (!input.element.isConnected) return
    const state = editor.state
    const slot = state.field(pendingReferences).find(item => item.key === key)
    if (!slot) return
    const effects = release.of(key)
    if (
      !reference
      || input.disabled
      || (slot.from > 0 && inExcerpt(editor, slot.from))
      || slot.to > (codeContextStart(input.value) ?? input.value.length)
    ) {
      editor.dispatch({ effects })
      return
    }
    const { from: left, to: right } = slot
    const token = conversationToken(reference, title)
    const insert = left === 0 && inExcerpt(editor, 0) ? token + '\n\n' : insertReference(input.value, left, right, token)
    const atEnd = state.selection.main.empty && state.selection.main.head === right
    beforeInsert?.(reference)
    editor.dispatch({
      changes: { from: left, to: right, insert },
      effects,
      ...(atEnd ? { selection: { anchor: left + insert.length }, scrollIntoView: true } : {}),
      userEvent: 'input.complete',
      annotations: isolateHistory.of('full'),
    })
  }
}
