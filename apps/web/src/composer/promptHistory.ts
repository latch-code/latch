import { splitChangeNote, type Message } from '@latch-code/protocol'
import { ownTextStart } from '../conversation.ts'

/**
 * The prompts the person sent in a session, oldest first, as ↑ and ↓ bring them back: their own words, without a fork's,
 * a rebuild's or an account move's carried record and without the Host's note about an undo; the same prompt sent twice
 * in a row counts once.
 */
export function sentPrompts(messages: readonly Message[]): string[] {
  const prompts: string[] = []
  for (const message of messages) {
    if (message.role !== 'user') continue
    const text = splitChangeNote(message.text.slice(ownTextStart(message))).text
    if (text.trim() && prompts.at(-1) !== text) prompts.push(text)
  }
  return prompts
}

/** Where a walk through the sent prompts stands: the prompt it put in the input, which the input still holds unchanged. */
export interface PromptWalk {
  index: number
  text: string
}

/**
 * What ↑ (`-1`) or ↓ (`1`) does to the input: the next draft and where the walk then stands (`null`: back at the empty
 * input it began from). Undefined when the key stays the editor's: a walk starts only from an empty input, and an
 * edit ends it.
 */
export function promptStep(
  prompts: readonly string[],
  walk: PromptWalk | null,
  draft: string,
  direction: -1 | 1,
): { walk: PromptWalk | null; draft: string } | undefined {
  const walking = walk !== null && draft === walk.text && prompts[walk.index] === walk.text
  if (!walking) {
    if (direction > 0 || draft !== '' || prompts.length === 0) return undefined
    const index = prompts.length - 1
    return { walk: { index, text: prompts[index]! }, draft: prompts[index]! }
  }
  const index = walk.index + direction
  if (index < 0) return undefined
  if (index >= prompts.length) return { walk: null, draft: '' }
  return { walk: { index, text: prompts[index]! }, draft: prompts[index]! }
}

/**
 * Where a walk stands once older prompts went in front of the `previousLength` it walked: the same prompt, moved by
 * what was added (a repeat across the join counts once, so the walk lands on the older copy). `null` for a walk that
 * had not started.
 */
export function promptWalkAfterOlder(prompts: readonly string[], walk: PromptWalk | null, previousLength: number): PromptWalk | null {
  if (walk === null) return null
  const moved = Math.min(prompts.length - 1, walk.index + prompts.length - previousLength)
  if (prompts[moved] === walk.text) return { index: moved, text: walk.text }
  const index = prompts.lastIndexOf(walk.text, moved)
  return index < 0 ? null : { index, text: walk.text }
}
