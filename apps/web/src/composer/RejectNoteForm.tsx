import { useLayoutEffect, useRef, useState } from 'react'
import { Button, InlineNotice } from '@latch-code/ui'
import { APPROVAL_COPY } from '../core/securityCopy.ts'
import { escapeIsLeftover } from '../escapeGrace.ts'
import { useDraft } from '../hooks/draftStore.ts'
import type { SendKey } from '../preferences.ts'
import type { RejectionNoteMode } from './useRejectionNote.ts'
import { PromptEditor, type PromptInput } from './PromptEditor.tsx'

/**
 * The note a rejection carries, written in the input's place once the person chose 拒绝并说明… on the approval. Its text
 * is its own: the input's draft waits under it untouched and comes back as it was when this closes. The send key (as the
 * input's) refuses with the note, Esc and 取消 close it; it takes no presses while the decision is on its way.
 */
export function RejectNoteForm({
  note,
  busy,
  sendKey,
  coarse,
  onClose,
  returnFocus,
}: {
  note: RejectionNoteMode
  busy: boolean
  sendKey: SendKey
  coarse: boolean
  onClose: () => void
  /** Puts focus back in the input once this goes, if it had it: closed, sent, or its approval settled elsewhere. */
  returnFocus: () => void
}) {
  const form = useRef<HTMLFormElement>(null)
  const input = useRef<PromptInput>(null)
  const latestReturn = useRef(returnFocus)
  latestReturn.current = returnFocus
  const text = useDraft(note.store)
  // Why the note cannot go, shown after a try and only while the note is still the one tried.
  const [refused, setRefused] = useState<{ text: string; reason: string }>()
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true })
    // A menu gives focus back to its trigger as it closes: take it once more after that.
    const frame = requestAnimationFrame(() => {
      if (!input.current?.element.contains(document.activeElement)) input.current?.focus({ preventScroll: true })
    })
    const box = form.current
    return () => {
      cancelAnimationFrame(frame)
      // Still in the page here: the input takes its place in the same commit, and focus once it is there.
      if (box?.contains(document.activeElement)) requestAnimationFrame(() => latestReturn.current())
    }
  }, [])
  const submit = () => {
    if (busy) return
    const reason = note.submit()
    setRefused(reason === undefined ? undefined : { text: note.store.get(), reason })
  }
  const error = refused?.text === text ? refused.reason : undefined
  return (
    <form
      ref={form}
      className="composer"
      aria-label={APPROVAL_COPY.noteTitle}
      onSubmit={event => {
        event.preventDefault()
        submit()
      }}>
      <div className="run-bar">{APPROVAL_COPY.noteTitle}</div>
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      <div className="composer-input">
        <PromptEditor
          inputRef={input}
          value={text}
          onChange={value => note.store.set(value)}
          catalogue={{}}
          attributes={{ label: APPROVAL_COPY.rejectPlaceholder }}
          placeholder={APPROVAL_COPY.rejectPlaceholder}
          disabled={busy}
          onKeyDown={event => {
            if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.getModifierState('AltGraph')) return false
            // Esc leaves the note, never refuses: the approval's own Esc sees it already taken.
            if (event.key === 'Escape' && !escapeIsLeftover(event)) {
              event.stopPropagation()
              onClose()
              return true
            }
            if (event.key !== 'Enter' || event.altKey || event.shiftKey || (event.ctrlKey && event.metaKey)) return false
            if (!(event.metaKey || event.ctrlKey) && (coarse || sendKey !== 'enter')) return false
            if (!event.repeat) submit()
            return true
          }}
        />
      </div>
      <div className="composer-toolbar">
        <div className="composer-controls" />
        <div className="composer-end">
          <Button size="sm" variant="ghost" onClick={onClose}>
            {APPROVAL_COPY.noteCancel}
          </Button>
          {/* Pressable with any text, so a note that cannot go says why here; 拒绝 on the approval refuses without it. */}
          <Button size="sm" type="submit" disabled={!text.trim()} loading={busy}>
            {APPROVAL_COPY.rejectAndSend}
          </Button>
        </div>
      </div>
    </form>
  )
}
