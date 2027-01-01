import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { TEAM_LIMITS, type TeamMemberView, type TeamRoster } from '@latch-code/protocol'
import { appendPrivateJsonl, clearTakenJsonl, readLines, writePrivateJson, type ProposalCursor } from './jsonl-reader.ts'

/**
 * The team tools' own files, apart from the proposals' so rounds never use up what a session may propose: the roster the
 * driver writes while the person lets the agent send work (`team.json`), the rounds the agent sends (one line per member,
 * gathered by a label), and the Host's word on each round (`{ line, ok, text }`, by its first line).
 */
export const TEAM_FILE = 'team.json'
export const ROUNDS_FILE = 'rounds.jsonl'
export const ROUND_ANSWERS_FILE = 'round-answers.jsonl'
/** Per session start: lines in the rounds file and bytes of one line and of the file; a line holds one prompt of 4000 characters. */
export const ROUND_LIMITS = { count: 64, line: 16 * 1024, bytes: 512 * 1024 } as const

/** Round lines a session may have sent over its life; past it nothing more is read. */
const ROUND_LINES = 1000
const PROMPT_PRINTABLE = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cf}]*$/u
const SINGLE_LINE_PRINTABLE = /^[^\p{Cc}\p{Cf}\u2028\u2029]*$/u

const roundLine = z.strictObject({
  kind: z.literal('send'),
  member: z.string().regex(/^m[1-9]$/u),
  prompt: z.string().trim().min(1).max(TEAM_LIMITS.promptChars).regex(PROMPT_PRINTABLE),
  group: z.strictObject({ label: z.string().regex(/^[A-Za-z0-9_-]{8,32}$/u), count: z.number().int().min(1).max(TEAM_LIMITS.members) }),
})

/** A member's `team_note`: one line, answered by its own line number. */
const noteLine = z.strictObject({
  kind: z.literal('note'),
  note: z.strictObject({
    kind: z.enum(['interface', 'decision', 'blocker']),
    text: z
      .string()
      .trim()
      .min(1)
      .max(TEAM_LIMITS.noteChars * 2)
      .regex(PROMPT_PRINTABLE),
    files: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(TEAM_LIMITS.ownsChars * 2)
          .regex(SINGLE_LINE_PRINTABLE),
      )
      .max(TEAM_LIMITS.noteFiles)
      .optional(),
  }),
})

export interface NoteCall {
  first: number
  note: z.infer<typeof noteLine>['note']
}

/** One `send_to_members` call, its lines gathered: `first` is the line the server waits for an answer on. */
export interface RoundCall {
  first: number
  sends: Array<{ member: string; prompt: string }>
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/**
 * The complete calls in the rounds file after `from`, read as the proposals are. A call's lines were written at once;
 * a call not yet whole is left for the next read. `refused`: the first line of each call that did not parse, to be
 * answered as refused.
 */
export async function readRounds(
  directory: string,
  from: ProposalCursor,
): Promise<{ calls: RoundCall[]; notes: NoteCall[]; refused: number[]; next: ProposalCursor }> {
  const rows = await readLines(directory, ROUNDS_FILE, from, { ...ROUND_LIMITS, count: ROUND_LINES })
  const calls: RoundCall[] = [],
    notes: NoteCall[] = [],
    refused: number[] = []
  let next = from
  for (let at = 0; at < rows.length;) {
    const head = rows[at]!
    if (head.oversized) {
      refused.push(head.index)
      next = { line: head.index + 1, offset: head.end }
      at++
      continue
    }
    const raw = parseJsonObject(head.text)
    if (!raw) {
      refused.push(head.index)
      next = { line: head.index + 1, offset: head.end }
      at++
      continue
    }
    if (raw.kind === 'note') {
      const note = noteLine.safeParse(raw)
      if (note.success) notes.push({ first: head.index, note: note.data.note })
      else refused.push(head.index)
      next = { line: head.index + 1, offset: head.end }
      at++
      continue
    }
    const firstSend = roundLine.safeParse(raw)
    if (!firstSend.success) {
      refused.push(head.index)
      next = { line: head.index + 1, offset: head.end }
      at++
      continue
    }
    const count = firstSend.data.group.count
    if (at + count > rows.length) break
    const sends: Array<{ member: string; prompt: string }> = [{ member: firstSend.data.member, prompt: firstSend.data.prompt }]
    let validGroup = true
    for (let offset = 1; offset < count; offset++) {
      const row = rows[at + offset]!
      if (row.oversized) {
        validGroup = false
        continue
      }
      const itemRaw = parseJsonObject(row.text)
      const itemSend = itemRaw ? roundLine.safeParse(itemRaw) : undefined
      if (!itemSend?.success || itemSend.data.group.label !== firstSend.data.group.label || itemSend.data.group.count !== count) {
        validGroup = false
        continue
      }
      sends.push({ member: itemSend.data.member, prompt: itemSend.data.prompt })
    }
    if (validGroup) calls.push({ first: head.index, sends })
    else refused.push(head.index)
    const last = rows[at + count - 1]!
    next = { line: last.index + 1, offset: last.end }
    at += count
  }
  return { calls, notes, refused, next }
}

/** The Host's word on one round call, by its first line: the round's number or why not, never the prompts. */
export function writeRoundAnswer(directory: string, line: number, ok: boolean, text: string): Promise<void> {
  return appendPrivateJsonl(directory, ROUND_ANSWERS_FILE, { line, ok, text: text.slice(0, 600) })
}

/**
 * What the agent reads of its team, written beside the server (0600, atomic): a lead's roster (`list_members`) while the
 * person lets it send work, or a member's view (`team_contract`) while its team is at work; removed when neither, and the
 * server lists the team tools only while it is there. A member's view has no `members`, so it never lists a lead's tools.
 */
export async function writeTeamRoster(directory: string, roster: TeamRoster | undefined, member?: TeamMemberView): Promise<void> {
  if (!roster && !member) {
    await rm(join(directory, TEAM_FILE), { force: true })
    return
  }
  await writePrivateJson(directory, TEAM_FILE, roster ?? { role: 'member', contract: member!.contract }, { durable: false })
}

/** As `clearTakenProposals`, for the rounds file and its answers. */
export function clearTakenRounds(directory: string, offset: number): Promise<boolean> {
  return clearTakenJsonl(directory, ROUNDS_FILE, ROUND_ANSWERS_FILE, offset)
}
