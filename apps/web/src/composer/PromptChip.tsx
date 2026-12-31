import type { ReactNode } from 'react'
import { SquareDashedMousePointer, ArrowUpDown, BookOpen, Image, ImageOff, MessageSquare, Quote, TriangleAlert, Users } from 'lucide-react'
import { CodeGlyph, Icon, Tooltip } from '@latch-code/ui'
import { escapeSecurityText } from '@latch-code/protocol'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { FileTypeIcon } from '../components/FileTypeIcon.tsx'
import { defineCopy } from '../core/i18n.ts'
import type { PromptChip } from './prompt-tokens.ts'

const COPY = defineCopy(
  {
    quote: '引用原句',
    conversation: '引用会话',
    skill: '技能 · ',
    skillLabel: '技能',
    command: '命令 · ',
    commandFallback: '斜杠命令',
    member: '成员 · ',
  },
  {
    quote: 'Quoted passage',
    conversation: 'Conversation reference',
    skill: 'Skill · ',
    skillLabel: 'Skill',
    command: 'Command · ',
    commandFallback: 'Slash command',
    member: 'Member · ',
  },
)

function CommandSlashGlyph() {
  return (
    <svg className="prompt-chip-slash" viewBox="0 0 7 14" width="7" height="14" fill="none" aria-hidden="true">
      <path d="M5.15 2.7L1.85 11.3" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
    </svg>
  )
}

/** What a chip says: a file by its name, the rest by the catalogue's name, never with its `$`, `/` or `@`. */
export const chipLabel = (chip: PromptChip): string =>
  chip.kind === 'quote' ? escapeHiddenCharacters(chip.name).replace(/\r?\n/gu, ' ') : escapeSecurityText(chip.name)

/** Plain-text summary of a chip's meaning: spoken for quotes, and used to compare chip identities. */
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

/** The leading glyph before the label: a crisp optical slash for commands, file type, book, or member mark. */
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
  if (chip.kind === 'command') return <CommandSlashGlyph />
  return chip.media ?? <Icon icon={Users} size={14} />
}

/** Structured floating info card for a chip in both the composer and conversation messages. */
export function chipHoverContent(chip: PromptChip, token: string): { variant?: 'preview'; content: ReactNode } {
  if (chip.kind === 'command') {
    return {
      variant: 'preview',
      content: (
        <span className="prompt-chip-card" data-kind="command">
          <span className="prompt-chip-card-head">
            <code className="prompt-chip-card-code">{`/${escapeSecurityText(chip.name)}`}</code>
            {chip.inputHint && <span className="prompt-chip-card-hint">{escapeSecurityText(chip.inputHint)}</span>}
          </span>
          <span className="prompt-chip-card-body">{escapeSecurityText(chip.description || COPY.commandFallback)}</span>
        </span>
      ),
    }
  }
  if (chip.kind === 'skill') {
    const invocation = token.trim() || `$${chip.name}`
    return {
      variant: 'preview',
      content: (
        <span className="prompt-chip-card" data-kind="skill">
          <span className="prompt-chip-card-head">
            <code className="prompt-chip-card-code">{escapeSecurityText(invocation)}</code>
            <span className="prompt-chip-card-meta">{COPY.skillLabel}</span>
          </span>
          {chip.description && <span className="prompt-chip-card-body">{escapeSecurityText(chip.description)}</span>}
        </span>
      ),
    }
  }
  if (chip.kind === 'member') {
    return {
      variant: 'preview',
      content: (
        <span className="prompt-chip-card" data-kind="member">
          <span className="prompt-chip-card-head">
            <span className="prompt-chip-card-meta">{escapeSecurityText(COPY.member + chip.name)}</span>
          </span>
          {chip.description && <span className="prompt-chip-card-body">{escapeSecurityText(chip.description)}</span>}
        </span>
      ),
    }
  }
  if (chip.kind === 'quote') {
    return {
      variant: 'preview',
      content: (
        <span className="prompt-chip-card" data-kind="quote">
          <span className="prompt-chip-card-head">
            <span className="prompt-chip-card-meta">{COPY.quote}</span>
          </span>
          <span className="prompt-chip-card-body prompt-chip-card-quote">{escapeHiddenCharacters(chip.name)}</span>
        </span>
      ),
    }
  }
  if (chip.kind === 'inspection') {
    return {
      variant: 'preview',
      content: (
        <span className="prompt-chip-card" data-kind="inspection">
          <span className="prompt-chip-card-head">
            <span className="prompt-chip-card-meta">{escapeSecurityText(chip.name)}</span>
          </span>
          {chip.description && <code className="prompt-chip-card-hint">{escapeSecurityText(chip.description)}</code>}
        </span>
      ),
    }
  }
  if (chip.kind === 'conversation') {
    return {
      variant: 'preview',
      content: (
        <span className="prompt-chip-card" data-kind="conversation">
          <span className="prompt-chip-card-head">
            <span className="prompt-chip-card-meta">{COPY.conversation}</span>
          </span>
          <span className="prompt-chip-card-body">{escapeSecurityText(chip.name)}</span>
        </span>
      ),
    }
  }
  if (chip.kind === 'element') {
    return {
      variant: 'preview',
      content: (
        <span className="prompt-chip-card" data-kind="element">
          <span className="prompt-chip-card-head">
            <span className="prompt-chip-card-meta">{escapeSecurityText(chip.name)}</span>
          </span>
          {chip.description && (
            <span className="prompt-chip-card-body prompt-chip-card-quote">{escapeHiddenCharacters(chip.description)}</span>
          )}
        </span>
      ),
    }
  }
  if (chip.kind === 'image' && chip.figureIssue && chip.description) {
    return {
      variant: 'preview',
      content: (
        <span className="prompt-chip-card" data-kind="image">
          <span className="prompt-chip-card-head">
            <span className="prompt-chip-card-meta">{escapeSecurityText(chip.name)}</span>
          </span>
          <span className="prompt-chip-card-body">{escapeSecurityText(chip.description)}</span>
        </span>
      ),
    }
  }
  if (chip.kind === 'file') {
    return {
      content: <span className="file-chip-tip-path">{chipTip(chip)}</span>,
    }
  }
  return { content: chipTip(chip) }
}

/** Portaled tooltip attached to an externally-created editor chip element. */
export function PromptChipTooltip({ anchor, chip, token }: { anchor: HTMLElement; chip: PromptChip; token: string }) {
  const hover = chipHoverContent(chip, token)
  return <Tooltip side="top" variant={hover.variant} anchor={anchor} content={hover.content} />
}

/**
 * A token as a chip, the same in the input (built by `PromptEditor`'s widget) and in a sent message: the glyph, the
 * label, and the token itself for assistive technology, which reads the text as it was written.
 */
export function PromptChipView({ chip, token }: { chip: PromptChip; token: string }) {
  const hover = chipHoverContent(chip, token)
  return (
    <Tooltip side="top" variant="preview" content={hover.content}>
      <span className="prompt-chip" data-kind={chip.kind} tabIndex={0}>
        <span className="prompt-chip-icon" aria-hidden="true">
          {chipIcon(chip)}
        </span>
        <span className="prompt-chip-label" aria-hidden="true">
          {chipLabel(chip)}
        </span>
        <span className="prompt-chip-token">{chipSpokenText(chip, token)}</span>
      </span>
    </Tooltip>
  )
}
