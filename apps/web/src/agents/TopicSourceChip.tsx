import type { ReactNode } from 'react'
import { Icon, MessageGlyph } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { sourceChip, sourceChipLabel } from './conversationSource.ts'
import { useLarkConversations } from './useAgentData.ts'

type ChipShell = Pick<ShellState, 'snapshot' | 'connection'>

function TopicSourceChip({ shell, sessionId }: { shell: ChipShell; sessionId: string }) {
  const { conversations: previews } = useLarkConversations(shell.snapshot, shell.connection === 'connected')
  const chip = sourceChip(sessionId, shell.snapshot.pluginTopics, previews)
  if (!chip) return null
  return (
    <span className="source-chip" data-source-chip={chip.service}>
      <Icon icon={MessageGlyph} size={12} />
      <VisibleText text={sourceChipLabel(chip)} />
    </span>
  )
}

/**
 * The chip that says which outside conversation a row's topic came from (「飞书 · 对话名」). Nothing is mounted, and
 * nothing is read, for a topic no outside conversation opened. Private previews belong to the connected Host and
 * device only, so the chip starts over when either changes.
 */
export function topicSourceChip(shell: ChipShell, sessionId: string): ReactNode {
  const { snapshot } = shell
  if (!snapshot.pluginTopics?.some(row => row.sessionId === sessionId)) return undefined
  const { device } = snapshot
  const reads = device.scopes.includes('view')
  const key = JSON.stringify([snapshot.instanceId, device.id, device.dataScope, reads, shell.connection, sessionId])
  return <TopicSourceChip key={key} shell={shell} sessionId={sessionId} />
}
