import { z } from 'zod'
import type { WorkCardProposal, WorkTodoProposal } from '@latch-code/sdk'
import { TEAM_LIMITS, WORK_PROPOSAL_LIMITS } from '@latch-code/protocol'
import { appendPrivateJsonl, clearTakenJsonl, readLines, type ProposalCursor } from './jsonl-reader.ts'

/** The file the proposal tools append to, one JSON line per proposal (per item of a group), in the session's private directory. */
export const PROPOSALS_FILE = 'proposals.jsonl'
/**
 * Per session: lines, bytes of one line, bytes of the file. The server refuses a call past any of them. A line holds one
 * skill body of up to 8000 characters and its metadata, including CJK text and JSON escapes.
 */
export const PROPOSAL_LIMITS = { count: 32, line: 36 * 1024, bytes: 256 * 1024 } as const
/** Where the driver writes the Host's word on each board line, `{ line, ok }`, for the server to answer the agent. */
export const ANSWERS_FILE = 'answers.jsonl'

/** One line of the file: a memory, a schedule, a skill, a proposed 待办 (one item of a group), or a change to the session's card. */
export type ProposalLine =
  | {
      /** Its position in the file, from 0. */
      index: number
      kind?: undefined
      content: string
      reason?: string
      category?: 'preference' | 'decision' | 'knowledge' | 'lesson'
    }
  | { index: number; kind: 'schedule'; name: string; plan: unknown; prompt: string }
  | { index: number; kind: 'skill'; name: string; description: string; content: string; reason?: string }
  | { index: number; kind: 'todo'; todo: WorkTodoProposal }
  | { index: number; kind: 'card'; card: WorkCardProposal }

/** Why a line was not handed over, as an enum: never its text. */
export type SkippedLine = 'not-json' | 'invalid'

const SINGLE_LINE_PRINTABLE = /^[^\p{Cc}\p{Cf}\u2028\u2029]*$/u
const MULTILINE_PRINTABLE = /^(?:[^\p{Cc}\p{Cf}]|\n)*$/u
const PROMPT_PRINTABLE = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cf}]*$/u

const singleLine = (max: number) => z.string().trim().min(1).max(max).regex(SINGLE_LINE_PRINTABLE)
const multiLine = (max: number) => z.string().trim().min(1).max(max).regex(MULTILINE_PRINTABLE)

const scheduleLine = z.object({
  kind: z.literal('schedule'),
  name: singleLine(80),
  // Checked against the scheduler's own schema by the Host.
  plan: z.unknown(),
  prompt: multiLine(4000),
})
const skillLine = z.strictObject({
  kind: z.literal('skill'),
  name: singleLine(80),
  description: singleLine(200),
  content: z.string().trim().min(1).max(8000).regex(PROMPT_PRINTABLE),
  reason: z.string().trim().max(500).regex(MULTILINE_PRINTABLE).optional(),
})
const proposalLine = z.object({
  category: z.enum(['preference', 'decision', 'knowledge', 'lesson']).optional(),
  content: multiLine(4000),
  reason: z.string().trim().max(500).regex(MULTILINE_PRINTABLE).optional(),
})
const idText = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u)
const tagList = z.array(z.string().max(64)).max(8)
// Strict: a line naming anything else (priority above all) is refused whole, never carried in part.
const todoLine = z.strictObject({
  kind: z.literal('todo'),
  title: singleLine(WORK_PROPOSAL_LIMITS.titleChars * 2),
  name: singleLine(TEAM_LIMITS.nameChars * 2).optional(),
  // As the Host keeps a 要求: tabs and line ends stay (an indented snippet, CRLF); other controls are refused.
  prompt: z.string().trim().min(1).max(WORK_PROPOSAL_LIMITS.promptChars).regex(PROMPT_PRINTABLE),
  project: idText.optional(),
  harness: idText.optional(),
  tags: tagList.optional(),
  owns: z
    .array(singleLine(TEAM_LIMITS.ownsChars * 2))
    .max(TEAM_LIMITS.ownsPaths)
    .optional(),
  after: z
    .array(singleLine(TEAM_LIMITS.nameChars * 4))
    .max(TEAM_LIMITS.members - 1)
    .optional(),
  specialist: z
    .string()
    .regex(/^s[1-9][0-9]*$/u)
    .optional(),
  group: z
    .strictObject({
      label: z.string().regex(/^[A-Za-z0-9_-]{8,32}$/u),
      goal: singleLine(WORK_PROPOSAL_LIMITS.goalChars * 2),
      size: z.number().int().min(2).max(WORK_PROPOSAL_LIMITS.entries).optional(),
    })
    .optional(),
})
const cardLine = z.strictObject({
  kind: z.literal('card'),
  target: z.enum(['session', 'todo']),
  title: singleLine(WORK_PROPOSAL_LIMITS.titleChars * 2).optional(),
  tags: tagList.optional(),
  note: singleLine(WORK_PROPOSAL_LIMITS.noteChars * 2).optional(),
})

export function clearTakenProposals(directory: string, offset: number): Promise<boolean> {
  return clearTakenJsonl(directory, PROPOSALS_FILE, ANSWERS_FILE, offset)
}

export function writeAnswer(directory: string, line: number, ok: boolean): Promise<void> {
  return appendPrivateJsonl(directory, ANSWERS_FILE, { line, ok })
}

export async function readProposals(
  directory: string,
  from: ProposalCursor,
): Promise<{ lines: ProposalLine[]; next: ProposalCursor; skipped: SkippedLine[] }> {
  const rows = await readLines(directory, PROPOSALS_FILE, from, PROPOSAL_LIMITS)
  const lines: ProposalLine[] = [],
    skipped: SkippedLine[] = []
  let line = from.line,
    offset = from.offset
  for (const row of rows) {
    const index = row.index
    line = index + 1
    offset = row.end
    if (row.oversized) {
      skipped.push('invalid')
      continue
    }
    let raw: unknown
    try {
      raw = JSON.parse(row.text)
    } catch {
      skipped.push('not-json')
      continue
    }
    if (raw && typeof raw === 'object' && 'kind' in raw && (raw.kind === 'todo' || raw.kind === 'card')) {
      if (raw.kind === 'todo') {
        const parsed = todoLine.safeParse(raw)
        if (parsed.success) {
          const { kind: _kind, ...todo } = parsed.data
          lines.push({ index, kind: 'todo', todo })
        } else skipped.push('invalid')
      } else {
        const parsed = cardLine.safeParse(raw)
        if (parsed.success) {
          const { kind: _kind, ...card } = parsed.data
          lines.push({ index, kind: 'card', card })
        } else skipped.push('invalid')
      }
      continue
    }
    if (raw && typeof raw === 'object' && 'kind' in raw) {
      if (raw.kind === 'skill') {
        const parsed = skillLine.safeParse(raw)
        if (parsed.success)
          lines.push({
            index,
            kind: 'skill',
            name: parsed.data.name,
            description: parsed.data.description,
            content: parsed.data.content,
            ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
          })
        else skipped.push('invalid')
        continue
      }
      const parsed = scheduleLine.safeParse(raw)
      if (parsed.success)
        lines.push({ index, kind: 'schedule', name: parsed.data.name, plan: parsed.data.plan, prompt: parsed.data.prompt })
      else skipped.push('invalid')
      continue
    }
    const parsed = proposalLine.safeParse(raw)
    if (parsed.success)
      lines.push({
        index,
        content: parsed.data.content,
        ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
        ...(parsed.data.category ? { category: parsed.data.category } : {}),
      })
    else skipped.push('invalid')
  }
  return { lines, next: { line, offset }, skipped }
}
