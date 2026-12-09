import { useState } from 'react'
import type { Approval } from '@latch-code/protocol'
import { rejectionNoteFor } from '../core/approvalDecision.ts'
import { removeAgentAnswers } from '../core/sessionDrafts.ts'
import { createDraftStore, useDraftSelect, type DraftStore } from '../hooks/draftStore.ts'

/**
 * Refusing with a note is a mode the person opens from the approval (拒绝并说明…): only what is written after that is
 * the note, in a text of its own, so the input's draft is never a note, never sent with a rejection and never cleared by
 * one. The mode belongs to the approval it was opened for and closes when that approval stops showing; Esc or 取消 close
 * it too, and the draft is still there. When it closes without the person (the approval settled elsewhere or expired, or
 * this device may no longer type), what they wrote is kept for that session with why (`left`), to put back or copy. A note that cannot go (too long, hidden characters) never stands in the way of
 * refusing: 拒绝 stays 拒绝, and only the note's own send says why. An agent's ask cannot carry text, and neither can an
 * older Host: there the mode is not offered. Nothing here decides anything the person did not press; the Host checks the
 * note.
 */
export interface NoteContext {
  /** The open session. */
  selectedId: string | null
  /** This device may give the open session input now: a note is input to the model, as typing is. */
  mayType: boolean
  /** A rejection's note reaches this session's model (`permission.rejectionNote`). */
  harnessTakesNote: boolean
}

/** Writing a note to go with refusing the approval the drawer shows. */
export interface RejectionNoteMode {
  /** The note is being written: its form stands in the input's place. */
  open: boolean
  /** The note can go: 拒绝 becomes 拒绝并发送. */
  ready: boolean
  /** Opens the mode with an empty note. */
  begin: () => void
  /** Closes it; the note goes with it, the draft stays. */
  end: () => void
  /** The note's own text, apart from the input's draft. */
  store: DraftStore
  /** Refuses with the note; returns why it cannot go, or nothing when it went or there is nothing to send. */
  submit: () => string | undefined
}

/** A note whose mode closed without the person, kept for its session: why, and the words, until put back or dismissed. */
export interface LeftNote {
  text: string
  why: 'settled' | 'locked'
  dismiss: () => void
}

/** Why a note's mode closed without the person, or undefined when nothing written is lost (or it went with a switch away). */
export function leftNoteWhy(
  openFor: { id: string; sessionId: string },
  now: { approvalId: string | undefined; selectedId: string | null; waiting?: readonly string[] | undefined },
  text: string,
): LeftNote['why'] | undefined {
  if (text.trim() === '' || now.selectedId !== openFor.sessionId) return undefined
  if (now.approvalId === openFor.id) return 'locked'
  // Still waiting, only paged away from: the person's own move.
  if (now.waiting?.includes(openFor.id)) return undefined
  return 'settled'
}

/** Whether a rejection of this approval can carry a note. */
export function takesNote(approval: Approval, context: NoteContext): boolean {
  return context.harnessTakesNote && context.mayType && approval.sessionId === context.selectedId
}

/** The rejection to send, or why the note cannot go with it. */
export function rejectionFor(
  approval: Approval,
  optionId: string | undefined,
  text: string,
  context: NoteContext,
): { problem: string } | { optionId: string | undefined; note?: string } {
  if (!takesNote(approval, context)) return { optionId }
  const checked = rejectionNoteFor(removeAgentAnswers(text))
  if (checked.problem) return { problem: checked.problem }
  return { optionId, ...(checked.note ? { note: checked.note } : {}) }
}

export function useRejectionNote(
  context: NoteContext & {
    /** The approval the drawer shows. */
    approval: Approval | undefined
    /** Every approval still waiting in the open session, the shown one among them. */
    waiting?: readonly string[] | undefined
    /** Resolves false when the rejection definitely did not take effect. */
    decide: (approval: Approval, optionId: string | undefined, note: string | undefined) => Promise<boolean>
    /** The option 拒绝 sends for this approval. */
    rejectOption: (approval: Approval) => string | undefined
  },
): {
  reject: (approval: Approval, optionId: string | undefined) => void
  /** Another decision sent from here (允许): the note's mode closing after it is not someone else's doing. */
  decidedHere: (approvalId: string) => void
  note?: RejectionNoteMode
  left?: LeftNote
} {
  const [store] = useState(createDraftStore)
  const [openFor, setOpenFor] = useState<{ id: string; sessionId: string } | null>(null)
  const [kept, setKept] = useState<{ sessionId: string; text: string; why: LeftNote['why'] }>()
  /** The approval a refusal was sent for from here: its going away is that refusal, not someone else's decision. */
  const [decided, setDecided] = useState<string>()
  const { approval } = context
  const offered = approval !== undefined && takesNote(approval, context)
  const open = offered && openFor?.id === approval.id
  // Another approval showing, another session, or a device that may no longer type: the mode does not come back with it.
  // What was written stays the person's: kept with why, unless they went to another session themselves.
  if (openFor !== null && !open) {
    const text = store.get()
    const why =
      decided === openFor.id
        ? undefined
        : leftNoteWhy(openFor, { approvalId: approval?.id, selectedId: context.selectedId, waiting: context.waiting }, text)
    setOpenFor(null)
    if (why) setKept({ sessionId: openFor.sessionId, text, why })
  }
  const left: LeftNote | undefined =
    kept && kept.sessionId === context.selectedId ? { text: kept.text, why: kept.why, dismiss: () => setKept(undefined) } : undefined
  const noteOf = (target: Approval, text: string) => {
    const rejection = rejectionFor(target, undefined, text, context)
    return 'note' in rejection ? rejection.note : undefined
  }
  // Only while the mode is open does the note's text render this hook, and then only as it turns sendable or not.
  const ready = useDraftSelect(store, text => open && approval !== undefined && noteOf(approval, text) !== undefined)
  /** 拒绝 from the drawer (its button or Esc): with the note only while the mode is open for this approval. */
  const reject = (target: Approval, optionId: string | undefined) => {
    const note = openFor?.id === target.id && takesNote(target, context) ? noteOf(target, store.get()) : undefined
    setDecided(target.id)
    void context.decide(target, optionId, note)
  }
  const decidedHere = (approvalId: string) => {
    setDecided(approvalId)
  }
  if (!offered) return { reject, decidedHere, ...(left ? { left } : {}) }
  return {
    reject,
    decidedHere,
    ...(left ? { left } : {}),
    note: {
      open,
      ready,
      store,
      begin: () => {
        store.set('')
        setKept(undefined)
        setOpenFor({ id: approval.id, sessionId: approval.sessionId })
      },
      end: () => {
        setOpenFor(null)
        store.set('')
      },
      submit: () => {
        if (!open) return undefined
        const rejection = rejectionFor(approval, context.rejectOption(approval), store.get(), context)
        if ('problem' in rejection) return rejection.problem
        if (rejection.note) {
          setDecided(approval.id)
          void context.decide(approval, rejection.optionId, rejection.note)
        }
        return undefined
      },
    },
  }
}
