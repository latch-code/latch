import type { ReactNode } from 'react'
import { Icon, MessageGlyph } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { sourceChip, sourceChipLabel } from './conversationSource.ts'

/** A chip reads only the shell's private inbox. Even a long attention list costs no additional preview requests. */
export function topicSourceChip(shell: Pick<ShellState, 'external'>, sessionId: string): ReactNode {
  if (!shell.external) return undefined
  const chip = sourceChip(sessionId, shell.external.bySession, shell.external.previews)
  if (!chip) return undefined
  return (
    <span className="source-chip" data-source-chip={chip.service}>
      <Icon icon={MessageGlyph} size={12} />
      <VisibleText text={sourceChipLabel(chip)} />
    </span>
  )
}
