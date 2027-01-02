import { Text } from '@codemirror/state'
import { matchedBrowserAnchors, readReferenceExcerpts } from './referenceExcerpts.ts'
import { imageReferences, type FigureWarning } from './imageReferences.ts'
import type { ReactNode } from 'react'
import type { FileMention, SessionCommand, SessionSkill } from '@latch-code/protocol'
import { replyQuotes } from '../conversation/replyQuote.ts'
import { mentionRanges } from '../fileMentions.ts'
import { sessionSourceTokens } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import { conversationTokens } from '../core/conversationReferences.ts'

const SOURCE_LABELS = defineCopy(
  { summary: '摘要', changes: '改动', recent_turns: '最近对话' },
  { summary: 'Summary', changes: 'Changes', recent_turns: 'Recent turns' },
)

/** A token of the draft that the current Harness's catalogue names; the draft itself stays plain text. */
export interface PromptMark {
  start: number
  end: number
  kind: 'skill' | 'command' | 'member' | 'conversation' | 'inspection' | 'quote' | 'image' | 'element'
  name: string
  description?: string
  inputHint?: string
  figureIssue?: FigureWarning['kind']
  /** A member's mark: its Harness's mark, drawn where the `@` is. */
  media?: ReactNode
}

export interface PromptCatalogue {
  browserAnchors?: readonly { text: string; label: string; hasNote?: boolean }[] | undefined
  figureIssues?: Readonly<Record<string, FigureWarning>> | undefined
  commands?: readonly Pick<SessionCommand, 'name' | 'description' | 'inputHint' | 'inline'>[] | undefined
  skills?: readonly SessionSkill[] | undefined
  /** Latch's own slash actions, run by the page and never sent. */
  actions?: readonly { name: string; description?: string; inputHint?: string }[] | undefined
  /** Members of the team this session leads: `@token` standing on its own is a member's chip. */
  members?: readonly { token: string; name: string; title: string; media?: ReactNode }[] | undefined
}

/**
 * Marks only what will be read as a token. `$name` skills follow the Codex wire (`(?:^|\s)(\$\S+)`, an exact catalogue
 * hit), so `请$skill` or `$skill。` stay text there and here. A Harness command or a `/skill:name` is the draft's first
 * word (the Host's `^\/(\S+)`, the menu's `initial`), and one the Harness carries out anywhere (`SessionCommand.inline`)
 * is marked wherever it stands alone; a Latch action may follow leading space and use `／`, as `latchActionOf` reads it.
 * Anything else, including unknown names, paths and URLs, stays plain.
 */
export function promptMarks(text: string, catalogue: PromptCatalogue): PromptMark[] {
  const marks: PromptMark[] = []
  const skills = new Map((catalogue.skills ?? []).map(skill => [skill.invocation, skill]))
  const skill = (start: number, invocation: string): PromptMark | undefined => {
    const found = skills.get(invocation)
    return found
      ? {
          start,
          end: start + invocation.length,
          kind: 'skill',
          name: found.name,
          ...(found.description ? { description: found.description } : {}),
        }
      : undefined
  }
  const head = /^\S+/u.exec(text)?.[0]
  if (head && !head.startsWith('$')) {
    const name = head.slice(1)
    const command = head.startsWith('/') ? catalogue.commands?.find(item => item.name === name) : undefined
    const mark =
      skill(0, head)
      ?? (command && {
        start: 0,
        end: head.length,
        kind: 'command' as const,
        name: command.name,
        ...(command.description ? { description: command.description } : {}),
        ...(command.inputHint ? { inputHint: command.inputHint } : {}),
      })
    if (mark) marks.push(mark)
  }
  if (!marks.length) {
    const action = /^(\s*)[/／]([^\s/／]+)(?=\s|$)/u.exec(text)
    const found = action && catalogue.actions?.find(item => item.name === action[2])
    if (action && found) {
      const start = action[1]!.length
      marks.push({
        start,
        end: start + 1 + found.name.length,
        kind: 'command',
        name: found.name,
        ...(found.description ? { description: found.description } : {}),
        ...(found.inputHint ? { inputHint: found.inputHint } : {}),
      })
    }
  }
  for (const match of text.matchAll(/(^|\s)(\$\S+)/gu)) {
    const mark = skill(match.index + match[1]!.length, match[2]!)
    if (mark) marks.push(mark)
  }
  if (catalogue.commands?.some(item => item.inline))
    for (const match of text.matchAll(/(?<=\s)\/(\S+)(?=\s|$)/gu)) {
      const command = catalogue.commands.find(item => item.inline && item.name === match[1])
      if (command)
        marks.push({
          start: match.index,
          end: match.index + match[0].length,
          kind: 'command',
          name: command.name,
          ...(command.description ? { description: command.description } : {}),
        })
    }
  for (const member of catalogue.members ?? [])
    for (let start = text.indexOf(member.token); start >= 0; start = text.indexOf(member.token, start + 1)) {
      const end = start + member.token.length
      if ((start === 0 || /\s/u.test(text[start - 1]!)) && (end === text.length || /\s/u.test(text[end]!)))
        marks.push({
          start,
          end,
          kind: 'member',
          name: member.name,
          ...(member.title !== member.name ? { description: member.title } : {}),
          ...(member.media ? { media: member.media } : {}),
        })
    }
  return marks
}

/** A token of the draft drawn as a chip: a catalogue mark, or a file or directory chosen with `@` whose marker is still in the text. */
export type PromptChip =
  | PromptMark
  | { start: number; end: number; kind: 'file'; name: string; root: string; path: string; directory?: true }

/**
 * Every chip of the draft, in order and never overlapping: the catalogue's marks and the `@root:path` markers of the
 * files currently referenced, each standing on its own between whitespace. Where two would overlap the earlier one wins.
 */
export function promptChips(
  text: string,
  catalogue: PromptCatalogue,
  refs: readonly FileMention[] = [],
  literalRanges?: readonly { from: number; to: number }[],
): PromptChip[] {
  const files: PromptChip[] = refs.flatMap(ref => {
    const baseName = ref.path.slice(ref.path.lastIndexOf('/') + 1) || ref.path
    return mentionRanges(text, ref).map(range => ({
      ...range,
      kind: 'file' as const,
      name: ref.directory ? `${baseName}/` : baseName,
      root: ref.root,
      path: ref.path,
      ...(ref.directory ? { directory: true as const } : {}),
    }))
  })
  const references: PromptMark[] = []
  for (const { from: start, to: end, anchor } of matchedBrowserAnchors(text, catalogue.browserAnchors)) {
    references.push({ start, end, kind: 'element', name: anchor.label, description: anchor.text })
  }
  for (const { start, token } of imageReferences(text, literalRanges)) {
    const warning = catalogue.figureIssues?.[token]
    const name = token.slice(1, -1).split(' · ')[0]!
    references.push({
      start,
      end: start + token.length,
      kind: 'image',
      name,
      description: warning?.kind === 'unsupported' ? name + ' · ' + warning.message : (warning?.message ?? token),
      ...(warning ? { figureIssue: warning.kind } : {}),
    })
  }
  for (const token of sessionSourceTokens(text)) {
    references.push({
      start: token.start,
      end: token.end,
      kind: 'inspection',
      name: token.title + ' · ' + SOURCE_LABELS[token.part],
      description: [token.projectId, token.sessionId, token.updatedAt].join(' · '),
    })
  }
  if (text.includes('[conversation-ref:')) {
    for (const match of conversationTokens(text))
      references.push({ start: match.index, end: match.index + match[0].length, kind: 'conversation', name: match[2]!, description: '' })
  }
  for (const { from, to, quote } of replyQuotes(text)) {
    // The composer appends a blank separator so typing beside the chip stays outside the quoted passage.
    const end = text.startsWith('\n\n', to) ? to + 2 : to
    references.push({ start: from, end, kind: 'quote', name: quote.text })
  }
  const all = [...promptMarks(text, catalogue), ...files, ...references].sort((a, b) => a.start - b.start || b.end - a.end)
  const chips: PromptChip[] = []
  for (const chip of all) {
    if (chip.end <= chip.start || chip.start < (chips.at(-1)?.end ?? 0)) continue
    // Quote chips own their `>` lines and `replyQuotes` already skips fenced code; every other chip is suppressed inside
    // literal ranges. Browser chips cover precisely one recognized element excerpt.
    if (chip.kind !== 'quote' && chip.kind !== 'element') {
      literalRanges ??= readReferenceExcerpts(Text.of(text.split('\n'))).literal
      if (literalRanges.some(range => chip.start < range.to && chip.end > range.from)) continue
    }
    chips.push(chip)
  }
  return chips
}
