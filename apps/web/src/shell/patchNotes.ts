import { escapeSecurityText, looksSecret, PROJECT_MULTILINE, type ChangedFile } from '@latch-code/protocol'
import type { DiffLine } from '../diff.ts'

export interface PatchNote {
  sessionId: string
  root: string
  path: string
  side: 'old' | 'new'
  number: number
  text: string
}

export function noteAt(sessionId: string, file: Pick<ChangedFile, 'root' | 'path'>, line: DiffLine): PatchNote | undefined {
  const side = line.kind === 'remove' ? 'old' : 'new'
  const number = side === 'old' ? line.oldLine : line.newLine
  if (!number || number < 1) return
  return { sessionId, root: file.root, path: file.path, side, number, text: '' }
}

export const noteKey = (note: PatchNote) => JSON.stringify([note.sessionId, note.root, note.path, note.side, note.number])

export function updateNote(notes: readonly PatchNote[], next: PatchNote) {
  const key = noteKey(next)
  const index = notes.findIndex(note => noteKey(note) === key)
  if (!next.text.trim()) return notes.filter((_, i) => i !== index)
  return index < 0 ? [...notes, next] : notes.with(index, next)
}

export const returnLimit = 600
export const validReason = (value: string) =>
  !!value.trim() && value.length <= returnLimit && PROJECT_MULTILINE.test(value) && !looksSecret(value)

// Only the reviewed message and a short locator go into the editable draft. Never include source lines or folder paths.
export function noteSummary(notes: readonly PatchNote[], sessions: readonly string[]) {
  return notes
    .map(note => {
      const name = escapeSecurityText(note.path.split('/').at(-1) ?? '').replace(/[\r\n\t]/gu, ' ')
      const source = sessions.length > 1 ? '#' + (sessions.indexOf(note.sessionId) + 1) + ' ' : ''
      const sign = note.side === 'old' ? '-' : ''
      return '[' + source + name + ':' + sign + 'L' + note.number + '] ' + note.text.trim()
    })
    .join('\n')
}
