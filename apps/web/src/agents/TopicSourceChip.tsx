import type { ReactNode } from 'react'
import { Icon, MessageGlyph } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { sourceChip, sourceChipLabel } from './conversationSource.ts'

/** A chip reads only the shell's private inbox. Even a long attention list costs no additional preview requests. */
export function topicSourceChip(shell: Pick<ShellState, 'snapshot' | 'external'>, sessionId: string): ReactNode {
  const chip = sourceChip(sessionId, shell.snapshot.pluginTopics, shell.external?.conversations ?? [])
  if (!chip) return undefined
  return (
    <span className="source-chip" data-source-chip={chip.service}>
      <Icon icon={MessageGlyph} size={12} />
      <VisibleText text={sourceChipLabel(chip)} />
    </span>
  )
}
