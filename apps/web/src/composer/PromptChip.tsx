import type { ReactNode } from 'react'
import { SquareDashedMousePointer, ArrowUpDown, BookOpen, Image, ImageOff, MessageSquare, Quote, TriangleAlert, Users } from 'lucide-react'
import { CodeGlyph, Icon } from '@latch-code/ui'
import { escapeSecurityText } from '@latch-code/protocol'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { FileTypeIcon } from '../components/FileTypeIcon.tsx'
import { defineCopy } from '../core/i18n.ts'
import type { PromptChip } from './prompt-tokens.ts'

const COPY = defineCopy(
  { quote: '引用原句', conversation: '引用会话', skill: '技能 · ', command: '命令 · ', member: '成员 · ' },
  { quote: 'Quoted passage', conversation: 'Conversation reference', skill: 'Skill · ', command: 'Command · ', member: 'Member · ' },
)

/** What a chip says: a file by its name, the rest by the catalogue's name, never with its `$`, `/` or `@`. */
export const chipLabel = (chip: PromptChip): string =>
  chip.kind === 'quote' ? escapeHiddenCharacters(chip.name).replace(/\r?\n/gu, ' ') : escapeSecurityText(chip.name)

/** The chip's hover: a file's root and whole path; a member's task; a skill's or command's name and description. */
export function chipTip(chip: PromptChip): string {
  if (chip.kind === 'element') return escapeHiddenCharacters(chip.description ?? chip.name)
  if (chip.kind === 'image') return chip.description ?? chip.name
  if (chip.kind === 'file') return escapeSecurityText(`${chip.root}:${chip.path}${chip.directory ? '/' : ''}`)
  if (chip.kind === 'quote') return COPY.quote + '\n' + escapeHiddenCharacters(chip.name)
  if (chip.kind === 'inspection') return escapeSecurityText(chip.name + '\n' + (chip.description ?? ''))
  if (chip.kind === 'conversation') return COPY.conversation + ' · ' + escapeSecurityText(chip.name)
  const head = (chip.kind === 'skill' ? COPY.skill : chip.kind === 'member' ? COPY.member : COPY.command) + chip.name
  return chip.description ? `${escapeSecurityText(head)}\n${escapeSecurityText(chip.description)}` : escapeSecurityText(head)
}

/** Read references by their meaning; their serialized source IDs are for the Host. */
export function chipSpokenText(chip: PromptChip, token: string): string {
  if (chip.kind === 'quote') return chipTip(chip)
  if (chip.kind === 'conversation' || chip.kind === 'inspection' || chip.kind === 'element') return chipLabel(chip)
  return escapeSecurityText(token)
}

/** The 14px glyph before the label: the file's type, a book, a code glyph, or the member's Harness mark. */
export function chipIcon(chip: PromptChip): ReactNode {
  if (chip.kind === 'image') {
    const glyph = { shifted: ArrowUpDown, missing: ImageOff, unsupported: TriangleAlert }
    return <Icon icon={chip.figureIssue ? glyph[chip.figureIssue] : Image} size={14} />
  }
  if (chip.kind === 'element') return <Icon icon={SquareDashedMousePointer} size={14} />
  if (chip.kind === 'file') return <FileTypeIcon path={chip.path} directory={chip.directory} mention />
  if (chip.kind === 'quote') return <Icon icon={Quote} size={14} />
  if (chip.kind === 'inspection') return <Icon icon={CodeGlyph} size={14} />
  if (chip.kind === 'conversation') return <Icon icon={MessageSquare} size={14} />
  if (chip.kind === 'skill') return <Icon icon={BookOpen} size={14} />
  if (chip.kind === 'command') return <Icon icon={CodeGlyph} size={14} />
  return chip.media ?? <Icon icon={Users} size={14} />
}

/**
 * A token as a chip, the same in the input (built by `PromptEditor`'s widget) and in a sent message: the glyph, the
 * label, and the token itself for assistive technology, which reads the text as it was written.
 */
export function PromptChipView({ chip, token }: { chip: PromptChip; token: string }) {
  return (
    <span className="prompt-chip" data-kind={chip.kind} title={chipTip(chip)}>
      <span className="prompt-chip-icon" aria-hidden="true">
        {chipIcon(chip)}
      </span>
      <span className="prompt-chip-label" aria-hidden="true">
        {chipLabel(chip)}
      </span>
      <span className="prompt-chip-token">{chipSpokenText(chip, token)}</span>
    </span>
  )
}
