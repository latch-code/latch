/** The output of a command that still runs, as its row shows it: credentials redacted, both ends kept. */
import { redactKnownSecrets, redactKnownSecretsAppended } from '@latch-code/core/node-kit'
import { appendOutput, TOOL_TEXT_LIMIT, type KeptOutput } from '../mapping.ts'

/** The longest credential that may still be on its way at the end of a line without an end. */
const OPEN_ROOM = 8 * 1024
const OPEN_STEP = 512

export interface CommandOutput {
  /** The finished lines, redacted. */
  kept: KeptOutput
  /** What follows them as it was printed: more of it may complete a credential. */
  open: string
  shown: string
  /** The line under way reads as one credential without an end: the rest of it is left out. */
  endless?: true
}

export function commandOutput(piece: string, before?: CommandOutput): CommandOutput {
  const from = before?.endless ? piece.search(/[\n\r]/u) : 0
  if (before && from < 0) return before
  const raw = (before?.open ?? '') + piece.slice(from)
  const masked = redactKnownSecretsAppended(raw)
  let { raw: ended, text: finished } = masked.state ?? { raw: 0, text: '' }
  const start = ended
  // A line without an end is taken in parts, and only where the cut goes through no credential.
  for (let cut = raw.length - OPEN_ROOM; cut - ended > TOOL_TEXT_LIMIT && cut > raw.length - 2 * OPEN_ROOM; cut -= OPEN_STEP) {
    const first = redactKnownSecrets(raw.slice(0, cut))
    if (first + redactKnownSecrets(raw.slice(cut)) !== masked.text) continue
    ended = cut
    finished = first
  }
  const endless = ended === start && raw.length - start > TOOL_TEXT_LIMIT + 2 * OPEN_ROOM
  if (endless) {
    ended = raw.length
    finished = `${masked.text}…`
  }
  const kept = appendOutput(before?.kept ?? { text: '', omitted: 0 }, finished)
  return {
    kept,
    open: raw.slice(ended),
    shown: endless ? kept.text : appendOutput(kept, masked.text.slice(finished.length)).text,
    ...(endless ? { endless } : {}),
  }
}
